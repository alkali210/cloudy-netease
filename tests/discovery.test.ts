// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { harness, present, song, songDetails, type Call } from "./harness.ts";

function discovery({ path, params }: Call) {
  if (path === "/api/v3/discovery/recommend/songs")
    return { data: { dailySongs: [song(2), song(1)] } };
  if (path === "/api/v3/song/detail") return songDetails(params);
  if (path === "/api/v1/discovery/recommend/resource") return { recommend: [{ id: 20 }] };
  if (path === "/api/toplist/detail") return { list: [30, 31, 32, 33, 34].map((id) => ({ id })) };
  if (path === "/api/personalized/playlist") return { result: [{ id: 40 }] };
}

// Podcast discovery keeps its first batch without offering unsupported append pagination.
test("podcasts omit pagination even when more popular shows are available", async () => {
  const h = await harness(({ path }) => {
    if (path === "/api/djradio/recommend/v1") return { djRadios: [{ id: 10 }] };
    if (path === "/api/djradio/hot/v1") return { djRadios: [{ id: 20 }], hasMore: true };
  });
  const page = await h.plugin.browse({ page: "podcasts" });
  assert.deepEqual(
    page.sections.flatMap((s) => (s.shows || []).map((p) => p.id)),
    ["10", "20"],
  );
  for (const section of page.sections) {
    assert.ok(!section.links?.length);
    assert.ok(!section.morePage);
  }
  assert.equal(h.calls.filter((c) => c.path === "/api/djradio/hot/v1").length, 1);
});

// Personalized playlist picks and public recommendations must remain distinct and in reference order.
test("home distinguishes daily songs, personal picks, official charts and public playlists", async () => {
  const h = await harness(discovery, { signedIn: true });
  const page = await h.plugin.home();
  assert.deepEqual(
    present(page.sections[0].tracks).map((t) => t.id),
    ["2", "1"],
  );
  assert.deepEqual(
    page.sections.slice(1).map((s) => present(s.playlists).map((p) => p.id)),
    [["20"], ["30", "31", "32", "33"], ["40"]],
  );
  const direct = await h.plugin.browse({ page: "daily" });
  assert.equal(page.sections[0].pageTitle, direct.title);
  assert.equal(page.sections[0].title, direct.subtitle);
  assert.ok(present(direct.description).includes(present(page.sections[0].subtitle)));
  assert.deepEqual(direct.sections[0].tracks, page.sections[0].tracks);
  const charts = await h.plugin.browse({ page: present(page.sections[2].morePage) });
  assert.deepEqual(
    charts.sections.flatMap((s) => present(s.playlists).map((p) => p.id)),
    ["30", "31", "32", "33", "34"],
  );
});

// Restored cookies determine personalization even before account() has completed.
test("home omits personal picks for guests but keeps them for restored sessions", async () => {
  for (const restored of [false, true]) {
    const h = await harness(discovery, {
      storage: restored ? { cookies: { MUSIC_U: "restored" } } : {},
    });
    const page = await h.plugin.home();
    assert.equal(
      h.calls.some((c) => c.path === "/api/v1/discovery/recommend/resource"),
      restored,
    );
    assert.equal(
      page.sections.some((s) => s.playlists?.some((p) => p.id === "20")),
      restored,
    );
    const direct = await h.plugin.browse({ page: "daily" });
    assert.ok(present(direct.description).includes(present(page.sections[0].subtitle)));
    assert.ok(present(page.sections[0].tracks).length);
  }
});

// Daily-song and chart failures must stay visible and retryable instead of vanishing from Home.
test("home keeps independent daily and chart retry links", async () => {
  let failing = true;
  const h = await harness(
    (call) => {
      if (
        failing &&
        ["/api/v3/discovery/recommend/songs", "/api/toplist/detail"].includes(call.path)
      )
        throw new Error("offline");
      return discovery(call);
    },
    { signedIn: true },
  );
  const page = await h.plugin.home();
  assert.deepEqual(
    present(page.sections[1].playlists).map((p) => p.id),
    ["20"],
  );
  assert.deepEqual(
    present(page.sections[3].playlists).map((p) => p.id),
    ["40"],
  );
  failing = false;
  for (const index of [0, 2]) {
    const target = present(page.sections[index].links)[0].page;
    assert.ok(new URL(target, "https://plugin.invalid/").searchParams.has("retry"));
    const recovered = await h.plugin.browse({ page: target });
    assert.ok(recovered.sections.some((s) => s.tracks?.length || s.playlists?.length));
  }
});

// A completely failed discovery load should trigger the host's whole-page retry.
test("home rejects a total discovery outage", async () => {
  const h = await harness(() => {
    throw new Error("offline");
  });
  await assert.rejects(h.plugin.home(), /offline/);
});

// Missing enriched metadata must not remove a song already present in the playlist payload.
test("playlist retains original metadata for omitted details without changing song order", async () => {
  const h = await harness(
    ({ path }) => {
      if (path === "/api/v6/playlist/detail")
        return {
          playlist: {
            id: 9,
            name: "Playlist",
            creator: { userId: 7, nickname: "Creator" },
            subscribed: true,
            description: "Description",
            trackCount: 3,
            trackIds: [3, 1, 2].map((id) => ({ id })),
            tracks: [song(2, { name: "Original song", privilege: { st: -1, pl: 0 } })],
          },
        };
      if (path === "/api/v3/song/detail")
        return {
          songs: [song(1), song(3)],
          privileges: [1, 3].map((id) => ({ id, st: 0, pl: 320000 })),
        };
    },
    { signedIn: true },
  );
  const page = await h.plugin.playlist({ id: "9" });
  assert.deepEqual(
    page.tracks.map((t) => t.id),
    ["3", "1", "2"],
  );
  assert.equal(page.tracks[2].name, "Original song");
  assert.equal(page.tracks[2].unavailable, true);
  assert.equal(page.mine, true);
  assert.equal(page.owner, "Creator");
  assert.equal(page.description, "Description");
});

// An old account's long playlist must stop requesting song batches after logout.
test("logout interrupts long playlist hydration before the next batch", async () => {
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await harness(
    async ({ path, params }) => {
      if (path === "/api/logout") return {};
      if (path === "/api/v6/playlist/detail")
        return {
          playlist: {
            id: 9,
            trackIds: Array.from({ length: 501 }, (_, i) => ({ id: i + 1 })),
          },
        };
      if (path === "/api/v3/song/detail") {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return songDetails(params);
      }
    },
    { signedIn: true },
  );
  const pending = h.plugin.playlist({ id: "9" });
  const rejected = assert.rejects(pending, /account changed/i);
  await ready;
  await h.plugin.signOut();
  release();
  await rejected;
  assert.equal(h.calls.filter((c) => c.path === "/api/v3/song/detail").length, 1);
});

// A slow batch must not hold up the next ones or change playback order.
test("playlist overlaps bounded detail batches and keeps original metadata and repeats", async () => {
  const ids = Array.from({ length: 2001 }, (_, i) => i + 1);
  ids.push(401);
  let active = 0,
    peak = 0;
  const finished: number[] = [];
  const h = await harness(async ({ path, params }) => {
    if (path === "/api/v6/playlist/detail")
      return {
        playlist: {
          id: 9,
          trackIds: ids.map((id) => ({ id })),
          tracks: [song(401, { name: "Original", fee: 1, privilege: { st: -1, pl: 0 } })],
        },
      };
    if (path === "/api/v3/song/detail") {
      const batch = songDetails(params);
      const first = batch.privileges[0].id;
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (first === 401) await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      finished.push(first);
      return batch;
    }
  });
  const { tracks } = await h.plugin.playlist({ id: "9" });
  assert.ok(peak > 1 && peak <= 4, "peak concurrency: " + peak);
  assert.ok(finished.indexOf(801) < finished.indexOf(401));
  assert.deepEqual(
    tracks.map((t) => t.id),
    ids.map(String),
  );
  assert.equal(tracks[400].name, "Original");
  assert.equal(tracks[400].unavailable, false);
  assert.deepEqual(tracks.at(-1), tracks[400]);
  const requested = h.calls
    .filter((c) => c.params.c)
    .flatMap((c) => JSON.parse(String(c.params.c)) as { id: number }[]);
  assert.deepEqual(
    requested.map((t) => t.id),
    [...new Set(ids)],
  );
});

// The fast path must not round a catalog ID or rewrite numbers in user text.
test("playlist preserves large IDs and escaped JSON in both replies", async () => {
  const h = await harness(({ path }) => {
    if (path === "/api/v6/playlist/detail")
      return new Response(
        '{"code":200,"playlist":{"id":9,"name":"数字 \\"id\\":9007199254740993,","trackIds":[{"id":9007199254740993},{"id":9007199254740995}],"tracks":[{"id":9007199254740993,"fee":1,"ar":[{"id":9007199254740997}]}]}}',
      );
    return new Response(
      '{"code":200,"songs":[{"id":9007199254740993},{"\\u0069d" : 9007199254740995, "al":{"id":9007199254740999},"name":"{\\"id\\":9007199254740995}"}],"privileges":[{"id":9007199254740993,"pl":320000,"st":0}]}',
    );
  });
  const page = await h.plugin.playlist({ id: "9" });
  assert.equal(page.name, '数字 "id":9007199254740993,');
  assert.equal(h.calls[1].params.c, '[{"id":9007199254740993},{"id":9007199254740995}]');
  assert.equal(page.tracks[0].artists[0].id, "9007199254740997");
  assert.equal(page.tracks[0].unavailable, false);
  assert.equal(page.tracks[1].id, "9007199254740995");
  assert.equal(page.tracks[1].album.id, "9007199254740999");
  assert.equal(page.tracks[1].name, '{"id":9007199254740995}');
});

// Already scheduled requests may finish after logout, but no worker may
// schedule another batch with the next account's session.
test("logout stops all active playlist workers", async () => {
  let resume!: () => void, ready!: () => void;
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let requests = 0;
  const h = await harness(
    async ({ path, params }) => {
      if (path === "/api/logout") return {};
      if (path === "/api/v6/playlist/detail")
        return {
          playlist: { id: 9, trackIds: Array.from({ length: 2400 }, (_, i) => ({ id: i + 1 })) },
        };
      if (path === "/api/v3/song/detail") {
        if (++requests > 1) {
          if (requests === 5) ready();
          await blocked;
        }
        return songDetails(params);
      }
    },
    { signedIn: true },
  );
  const rejected = assert.rejects(h.plugin.playlist({ id: "9" }), /account changed/i);
  await started;
  await h.plugin.signOut();
  resume();
  await rejected;
  assert.equal(requests, 5);
});

// playlistHead returns playlist metadata, all track IDs and the initial prefix in one round trip.
test("playlistHead returns first tracks and full trackIds in one request", async () => {
  const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
  const h = await harness(({ path, params }) => {
    if (path === "/api/v6/playlist/detail") {
      const n = Number(params.n);
      return {
        playlist: {
          id: 9,
          name: "长歌单",
          trackCount: ids.length,
          trackIds: ids.map((id) => ({ id })),
          tracks: ids.slice(0, n).map((id) => song(id, { name: `Song ${id}` })),
        },
        privileges: ids.slice(0, n).map((id) => ({ id, st: 0, pl: 320000 })),
      };
    }
    throw new Error("unexpected call: " + path);
  });
  const head = await h.plugin.cloudy.library.playlistHead({ id: "9", limit: 100 });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].params.n, "100");
  assert.equal(head.name, "长歌单");
  assert.equal(head.trackCount, 1200);
  assert.equal(head.tracks.length, 100);
  assert.equal(head.tracks[0].id, "1");
  assert.equal(head.tracks[99].id, "100");
  assert.equal(head.trackIds.length, 1200);
  assert.equal(head.trackIds[1199], "1200");
});

// details overlaps bounded batches while preserving exact caller order.
test("details overlaps bounded batches and preserves input order", async () => {
  const ids = Array.from({ length: 1600 }, (_, i) => String(i + 1));
  let active = 0,
    peak = 0;
  const h = await harness(async ({ path, params }) => {
    if (path === "/api/v3/song/detail") {
      const batch = songDetails(params);
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (batch.privileges[0].id === 401)
        await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return batch;
    }
  });
  const tracks = await h.plugin.cloudy.library.details({ ids });
  assert.ok(peak > 1 && peak <= 4, "peak concurrency: " + peak);
  assert.deepEqual(
    tracks.map((t) => t.id),
    ids,
  );
});

// playlistHead drops malformed track IDs so batched library.details calls never fail a whole chunk.
test("playlistHead filters invalid trackIds before returning", async () => {
  const h = await harness(({ path }) => {
    if (path === "/api/v6/playlist/detail") {
      return {
        playlist: {
          id: 9,
          name: "异常列表",
          trackCount: 4,
          trackIds: [{ id: 1 }, { id: 0 }, { id: "bad" }, { id: 2 }],
          tracks: [song(1, { name: "One" }), song(2, { name: "Two" })],
        },
        privileges: [
          { id: 1, st: 0, pl: 320000 },
          { id: 2, st: 0, pl: 320000 },
        ],
      };
    }
    throw new Error("unexpected call: " + path);
  });
  const head = await h.plugin.cloudy.library.playlistHead({ id: "9", limit: 10 });
  assert.deepEqual(head.trackIds, ["1", "2"]);
  assert.deepEqual(
    head.tracks.map((t) => t.id),
    ["1", "2"],
  );
});

// details stops scheduling remaining batches once one batch fails.
test("details stops scheduling further batches after a failure", async () => {
  const ids = Array.from({ length: 4000 }, (_, i) => String(i + 1));
  let calls = 0;
  const h = await harness(async ({ path, params }) => {
    if (path === "/api/v3/song/detail") {
      const n = ++calls;
      if (n === 2) {
        return new Response("upstream error", { status: 500 });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      return songDetails(params);
    }
  });
  await assert.rejects(h.plugin.cloudy.library.details({ ids }));
  // Batch 1 ran serially; workers only launched up to 4 concurrent follow-ups and stopped.
  assert.ok(calls <= 5, "expected early stop, got calls=" + calls);
});

// parseSongData prefers host.parseJSON when provided and picture() fast path normalizes CDN URLs.
test("playlistHead uses host.parseJSON and picture fast path preserves CDN sizing rules", async () => {
  let parseCalls = 0;
  const h = await harness(
    ({ path }) => {
      if (path === "/api/v6/playlist/detail") {
        return {
          playlist: {
            id: 9,
            name: "测试",
            coverImgUrl: "http://p1.music.126.net/abc/cover.jpg",
            trackCount: 3,
            trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }],
            tracks: [
              song(1, { al: { id: 10, name: "A", picUrl: "http://p2.music.126.net/x.jpg" } }),
              song(2, {
                al: { id: 11, name: "B", picUrl: "https://p2.music.126.net/y.jpg?param=90y90&k=1" },
              }),
              song(3, { al: { id: 12, name: "C", picUrl: "https://example.com/z.jpg" } }),
            ],
          },
          privileges: [
            { id: 1, st: 0, pl: 320000 },
            { id: 2, st: 0, pl: 320000 },
            { id: 3, st: 0, pl: 320000 },
          ],
        };
      }
    },
    {
      parseJSON: (raw: string) => {
        parseCalls++;
        return JSON.parse(raw);
      },
    },
  );
  const head = await h.plugin.cloudy.library.playlistHead({ id: "9", limit: 10 });
  assert.equal(parseCalls, 1);
  assert.equal(head.imageUrl, "https://p1.music.126.net/abc/cover.jpg?param={size}y{size}");
  assert.equal(head.tracks[0].album.imageUrl, "https://p2.music.126.net/x.jpg?param={size}y{size}");
  assert.equal(
    head.tracks[1].album.imageUrl,
    "https://p2.music.126.net/y.jpg?k=1&param={size}y{size}",
  );
  assert.equal(head.tracks[2].album.imageUrl, "https://example.com/z.jpg");
});
