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
  const privileges = new Map<string, Privilege>();
  const privList = result?.privileges;
  if (privList) {
    for (let i = 0; i < privList.length; i++) {
      const p = privList[i];
      privileges.set(String(p.id), p);
    }
  }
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
  let next = 0;
  async function readNext() {
    if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
    const index = next++;
    if (index >= batches.length) return;
    results[index] = await detailBatch(batches[index], partial, generation);
  }
  // Keep the first batch serial so an immediate logout does not schedule extra requests.
  await readNext();
  if (next < batches.length) {
    const count = Math.min(detailWorkers, batches.length - next);
    const workers = new Array<Promise<void>>(count);
    for (let i = 0; i < count; i++) {
      workers[i] = (async () => {
        while (next < batches.length) await readNext();
      })();
    }
    await Promise.all(workers);
  }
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
  let next = 0;
  async function readBatch() {
    if (generation !== session.epoch) throw new Error(tr("The account changed. Reload this page."));
    const batch = unique.slice(next, next + batchSize);
    next += batchSize;
    const found = await detailBatch(batch, true, generation);
    for (let i = 0; i < batch.length; i++) {
      const key = batch[i];
      const detail = found.get(key);
      if (!detail) continue;
      const original = songs.get(key);
      if (!original) songs.set(key, detail);
      else if (detail.privilege) original.privilege = detail.privilege;
    }
  }
  // A logout during the first batch should stop there. After that, overlap
  // the network waits without sending all 25 requests at once.
  if (unique.length) await readBatch();
  if (next < unique.length) {
    const count = Math.min(detailWorkers, Math.ceil((unique.length - next) / batchSize));
    const workers = new Array<Promise<void>>(count);
    for (let i = 0; i < count; i++) {
      workers[i] = (async () => {
        while (next < unique.length) await readBatch();
      })();
    }
    await Promise.all(workers);
  }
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
