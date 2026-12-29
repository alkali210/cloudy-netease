// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { eapi } from "./api.js";
import { optionalID } from "./call.js";
import { toTrack } from "./models.js";
import type { Privilege, ServiceSong } from "./service-types.js";
import { session } from "./session.js";
import type { ID } from "./types.js";
import { id, tr } from "./utils.js";

const batchSize = 400;
const detailWorkers = 4;

export function privilegeMap(privList?: Privilege[]) {
  const privileges = new Map<string, Privilege>();
  if (privList) {
    for (let i = 0; i < privList.length; i++) {
      const p = privList[i];
      privileges.set(String(p.id), p);
    }
  }
  return privileges;
}

// Run the first batch serially so an immediate logout or error does not
// schedule extra requests, then run the rest across bounded workers.
async function runDetailBatches(
  totalBatches: number,
  generation: number,
  run: (index: number) => Promise<void>,
) {
  if (totalBatches <= 0) return;
  let next = 0;
  let failed = false;
  async function step() {
    if (failed) return;
    if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
    const index = next++;
    if (index >= totalBatches) return;
    try {
      await run(index);
    } catch (e) {
      failed = true;
      throw e;
    }
  }
  await step();
  if (next < totalBatches && !failed) {
    const count = Math.min(detailWorkers, totalBatches - next);
    const workers = new Array<Promise<void>>(count);
    for (let i = 0; i < count; i++) {
      workers[i] = (async () => {
        while (!failed && next < totalBatches) await step();
      })();
    }
    await Promise.all(workers);
  }
}

async function detailBatch(batch: string[], partial: boolean, generation: number) {
  const parts = new Array<string>(batch.length);
  for (let i = 0; i < batch.length; i++) parts[i] = '{"id":' + batch[i] + "}";
  const result = await eapi<{ songs?: ServiceSong[]; privileges?: Privilege[] }>(
    "/api/v3/song/detail",
    { c: "[" + parts.join(",") + "]" },
  ).catch((e) => {
    if (!partial || session.epoch !== generation) throw e;
    return null;
  });
  if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
  const privileges = privilegeMap(result?.privileges);
  const songs = new Map<string, ServiceSong>();
  const songList = result?.songs;
  if (songList) {
    for (let i = 0; i < songList.length; i++) {
      const song = songList[i];
      const key = String(song.id);
      song.privilege = privileges.get(key) ?? song.privilege;
      songs.set(key, song);
    }
  }
  return songs;
}

export async function details(ids: ID[], partial = false) {
  const generation = session.epoch;
  if (!ids.length) return [];
  const normalized = new Array<string>(ids.length);
  for (let i = 0; i < ids.length; i++) normalized[i] = id(ids[i]);
  const batches: string[][] = [];
  for (let i = 0; i < normalized.length; i += batchSize) {
    batches.push(normalized.slice(i, i + batchSize));
  }
  const results = new Array<Map<string, ServiceSong>>(batches.length);
  await runDetailBatches(batches.length, generation, async (index) => {
    results[index] = await detailBatch(batches[index], partial, generation);
  });
  const out = [];
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const songs = results[b];
    for (let i = 0; i < batch.length; i++) {
      const song = songs.get(batch[i]);
      if (song) out.push(toTrack(song));
    }
  }
  return out;
}

// Ask once per ID, then walk the playlist itself to keep repeats and order.
// Keep the playlist's metadata, filling in missing songs and account-specific
// privileges from song/detail. Convert each entry to a Track only once.
export async function playlistTracks(ids: string[], raw: ServiceSong[], generation: number) {
  const songs = new Map<string, ServiceSong>();
  for (let i = 0; i < raw.length; i++) songs.set(String(raw[i].id), raw[i]);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const k = ids[i];
    if (seen.has(k)) continue;
    seen.add(k);
    const clean = optionalID(k);
    if (clean) unique.push(clean);
  }
  const batchCount = Math.ceil(unique.length / batchSize);
  await runDetailBatches(batchCount, generation, async (index) => {
    const start = index * batchSize;
    const batch = unique.slice(start, start + batchSize);
    const found = await detailBatch(batch, true, generation);
    for (let i = 0; i < batch.length; i++) {
      const key = batch[i];
      const detail = found.get(key);
      if (!detail) continue;
      const original = songs.get(key);
      if (!original) songs.set(key, detail);
      else if (detail.privilege) original.privilege = detail.privilege;
    }
  });
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const song = songs.get(ids[i]);
    if (song) out.push(toTrack(song));
  }
  return out;
}

export async function hydrate(songs: ServiceSong[]) {
  if (!songs?.length) return [];
  // Keep unavailable entries visible, but prefer the eapi's account-aware privileges.
  const generation = session.epoch;
  const tracks = await details(
    songs.map((t) => t.id),
    true,
  ).catch((e) => {
    if (generation !== session.epoch) throw e;
    return [];
  });
  const byID = new Map(tracks.map((t) => [t.id, t]));
  return songs.map((t) => toTrack(t, byID.get(String(t.id))?.extra?.privilege));
}
