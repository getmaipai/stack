// STACK-WATCH-01: the watch routes and the stored-copy route, through the app, with the scheduler's feed fetch scripted.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "@/app";
import { db } from "@/db";
import { mediaSegments } from "@/db/schema";
import { __resetEventsForTests } from "@/lib/events";
import { __resetJobsForTests, registerJobRunner } from "@/lib/jobs";
import { SEGMENTS_JOB_KIND, segmentMediaStoreDirForTests } from "@/segments/service/service";
import { __resetSettingsForTests } from "@/settings";
import { __resetWatchesForTests, setWatchDepsForTests, watchPollsSettled, watchTick } from "@/watches/service";

const FEED = "https://feeds.example.com/show.xml";
const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>The Show</title><item><title>One</title><guid>g1</guid><pubDate>Wed, 25 Nov 2026 08:00:00 GMT</pubDate><enclosure url="https://cdn.example.com/1.mp3"/></item></channel></rss>`;
const call = (method: string, path: string, body?: unknown) => app.request(`/stack/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
let fetched = 0;

beforeEach(() => {
  __resetEventsForTests(); __resetJobsForTests(); __resetWatchesForTests(); __resetSettingsForTests(); db.delete(mediaSegments).run(); fetched = 0;
  setWatchDepsForTests({ fetchFeed: async () => { fetched++; return rss; } });
  registerJobRunner(SEGMENTS_JOB_KIND, async () => new Promise(() => {}), { lane: { name: "idle", cap: 8 } });
});
afterEach(() => { __resetJobsForTests(); __resetWatchesForTests(); __resetSettingsForTests(); });

test("POST /watches registers once per feed address, answers the watch and updates the interval on a repeat", async () => {
  const first = await call("POST", "/watches", { feedUrl: FEED });
  expect(first.status).toBe(200);
  const { watch } = await first.json() as { watch: { id: string; intervalMin: number; state: string; enabled: boolean } };
  expect(watch).toMatchObject({ intervalMin: 60, state: "idle", enabled: true });
  const again = await call("POST", "/watches", { feedUrl: "HTTPS://feeds.example.com/show.xml", intervalMin: 1440 });
  expect((await again.json() as { watch: { id: string; intervalMin: number } }).watch).toMatchObject({ id: watch.id, intervalMin: 1440 });
  const list = await (await call("GET", "/watches")).json() as { watches: unknown[] };
  expect(list.watches).toHaveLength(1);
});

test("POST /watches rejects an address that cannot be watched and an interval that is not offered, with what to do", async () => {
  const bad = await call("POST", "/watches", { feedUrl: "ftp://x.example/feed" });
  expect(bad.status).toBe(422);
  expect((await bad.json() as { error: string }).error).toMatch(/Only http and https.*https:\/\//);
  expect((await call("POST", "/watches", { feedUrl: FEED, intervalMin: 45 })).status).toBe(400);
  expect((await call("POST", "/watches", { feedUrl: FEED, backfill: 11 })).status).toBe(400);
});

test("status by feed address and detail by id answer the watch with its episodes; an unknown one is 404 with a way forward", async () => {
  expect((await call("GET", `/watches/status?feedUrl=${encodeURIComponent(FEED)}`)).status).toBe(404);
  const { watch } = await (await call("POST", "/watches", { feedUrl: FEED })).json() as { watch: { id: string } };
  await watchTick();
  const byFeed = await call("GET", `/watches/status?feedUrl=${encodeURIComponent("HTTPS://Feeds.Example.com/show.xml#x")}`);
  expect(byFeed.status).toBe(200);
  const body = await byFeed.json() as { watch: { id: string; title: string; lastCheckedAt: string }; episodes: Array<{ guid: string; state: string; percent: number | null; fix: unknown; fileSha256: string | null }> };
  expect(body.watch).toMatchObject({ id: watch.id, title: "The Show" });
  expect(body.episodes).toHaveLength(1);
  expect(body.episodes[0]).toMatchObject({ guid: "g1", fileSha256: null, fix: null });
  const byId = await (await call("GET", `/watches/${watch.id}`)).json() as { episodes: unknown[] };
  expect(byId.episodes).toHaveLength(1);
  const missing = await call("GET", "/watches/nope");
  expect(missing.status).toBe(404);
  expect((await missing.json() as { error: string }).error).toMatch(/list the watches/);
});

test("PATCH changes the interval and switches a watch off, which then refuses a check with what to do", async () => {
  const { watch } = await (await call("POST", "/watches", { feedUrl: FEED })).json() as { watch: { id: string } };
  const patched = await call("PATCH", `/watches/${watch.id}`, { intervalMin: 30, enabled: false });
  expect((await patched.json() as { watch: { intervalMin: number; enabled: boolean } }).watch).toMatchObject({ intervalMin: 30, enabled: false });
  const check = await call("POST", `/watches/${watch.id}/check`);
  expect(check.status).toBe(409);
  expect((await check.json() as { error: string }).error).toMatch(/paused.*enabled: true/);
  expect((await call("PATCH", "/watches/nope", { enabled: true })).status).toBe(404);
  expect((await call("PATCH", `/watches/${watch.id}`, { intervalMin: 7 })).status).toBe(400);
});

test("POST /watches/{id}/check answers 202, runs one poll, and the result shows on the watch", async () => {
  const { watch } = await (await call("POST", "/watches", { feedUrl: FEED })).json() as { watch: { id: string } };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setWatchDepsForTests({ fetchFeed: async () => { fetched++; await gate; return rss; } });
  const first = await call("POST", `/watches/${watch.id}/check`);
  const second = await call("POST", `/watches/${watch.id}/check`);
  expect(first.status).toBe(202);
  expect(second.status).toBe(202);
  expect((await second.json() as { watch: { state: string } }).watch.state).toBe("checking");
  release();
  await watchPollsSettled();
  expect(fetched).toBe(1);
  const after = await (await call("GET", `/watches/${watch.id}`)).json() as { watch: { state: string; lastCheckedAt: string | null }; episodes: unknown[] };
  expect(after.watch.state).toBe("idle");
  expect(after.watch.lastCheckedAt).not.toBeNull();
  expect(after.episodes).toHaveLength(1);
  expect((await call("POST", "/watches/nope/check")).status).toBe(404);
});

test("POST /watches/{id}/episodes/retry refuses an episode that has not failed and an unknown one, and requeues a failed one", async () => {
  const { watch } = await (await call("POST", "/watches", { feedUrl: FEED })).json() as { watch: { id: string } };
  await watchTick();
  const notFailed = await call("POST", `/watches/${watch.id}/episodes/retry`, { guid: "g1" });
  expect(notFailed.status).toBe(409);
  expect((await notFailed.json() as { error: string }).error).toMatch(/Only an episode that failed/);
  expect((await call("POST", `/watches/${watch.id}/episodes/retry`, { guid: "zzz" })).status).toBe(404);
  expect((await call("POST", "/watches/nope/episodes/retry", { guid: "g1" })).status).toBe(404);
  const { db: database } = await import("@/db");
  const { mediaWatchEpisodes } = await import("@/db/schema");
  database.update(mediaWatchEpisodes).set({ state: "failed", reason: "The media host returned HTTP 404." }).run();
  const retried = await call("POST", `/watches/${watch.id}/episodes/retry`, { guid: "g1" });
  expect(retried.status).toBe(200);
  expect((await retried.json() as { episode: { state: string; reason: string | null; fix: unknown } }).episode).toMatchObject({ reason: null, fix: null });
});

test("POST /watches/{id}/episodes/retry requeues a ready episode whose stored audio was removed, and still refuses one that has its file", async () => {
  const { watch } = await (await call("POST", "/watches", { feedUrl: FEED })).json() as { watch: { id: string } };
  await watchTick();
  const sha = "a".repeat(64);
  const dir = segmentMediaStoreDirForTests(); mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sha}.audio`); writeFileSync(file, "audio");
  const record = { fileSha256: sha, segments: [], hlc: "0" };
  db.insert(mediaSegments).values({ fileSha256: sha, pipelineVersion: "x", recordJson: JSON.stringify(record), sourcePath: file, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as never).run();
  const { mediaWatchEpisodes } = await import("@/db/schema");
  db.update(mediaWatchEpisodes).set({ state: "ready", fileSha256: sha }).run();
  expect((await call("POST", `/watches/${watch.id}/episodes/retry`, { guid: "g1" })).status).toBe(409);
  rmSync(file);
  const retried = await call("POST", `/watches/${watch.id}/episodes/retry`, { guid: "g1" });
  expect(retried.status).toBe(200);
  expect((await retried.json() as { episode: { state: string } }).episode.state).not.toBe("ready");
});

test("DELETE /watches/{id} forgets the watch and answers 404 the second time", async () => {
  const { watch } = await (await call("POST", "/watches", { feedUrl: FEED })).json() as { watch: { id: string } };
  expect(await (await call("DELETE", `/watches/${watch.id}`)).json()).toEqual({ deleted: true });
  const again = await call("DELETE", `/watches/${watch.id}`);
  expect(again.status).toBe(404);
  expect(((await (await call("GET", "/watches")).json()) as { watches: unknown[] }).watches).toEqual([]);
});

test("the OpenAPI document lists the watch routes and the stored-copy route", async () => {
  const doc = await (await app.request("/api/openapi.json")).json() as { paths: Record<string, Record<string, unknown>> };
  expect(Object.keys(doc.paths).filter((p) => p.startsWith("/stack/v1/watches")).sort()).toEqual(["/stack/v1/watches", "/stack/v1/watches/status", "/stack/v1/watches/{id}", "/stack/v1/watches/{id}/check", "/stack/v1/watches/{id}/episodes/retry"]);
  expect(doc.paths["/stack/v1/segments/{sha256}/source"]).toBeDefined();
});

// ------------------------------------------------------------------ GET /segments/{sha256}/source
const HASH = "e".repeat(64);
function storeCopy(hash: string, bytes: Uint8Array): void {
  const now = new Date().toISOString();
  const path = join(segmentMediaStoreDirForTests(), `${hash}.audio`);
  writeFileSync(path, bytes);
  const record = { fileSha256: hash, durationSec: 10, segments: [], producedBy: { transcriptRevision: "r", modelId: "m", pipelineVersion: "1", createdAt: now }, created_at: now, hlc: "1:0:segmentsnode", provenance: "stack:media.segments" };
  db.insert(mediaSegments).values({ fileSha256: hash, pipelineVersion: "1", recordJson: JSON.stringify(record), sourcePath: path, createdAt: now, updatedAt: now }).run();
}
const bytes = new Uint8Array([0x49, 0x44, 0x33, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);

test("GET /segments/{sha256}/source streams the stored copy whole, with its type and a validator", async () => {
  storeCopy(HASH, bytes);
  const response = await call("GET", `/segments/${HASH}/source`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("audio/mpeg");
  expect(response.headers.get("accept-ranges")).toBe("bytes");
  expect(response.headers.get("content-length")).toBe(String(bytes.length));
  expect(response.headers.get("etag")).toBe(`"${HASH}"`);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
});

test("GET /segments/{sha256}/source answers byte ranges with 206, an open end, a suffix, and 416 past the end", async () => {
  storeCopy(HASH, bytes);
  const get = (range: string) => app.request(`/stack/v1/segments/${HASH}/source`, { headers: { range } });
  const middle = await get("bytes=3-6");
  expect(middle.status).toBe(206);
  expect(middle.headers.get("content-range")).toBe(`bytes 3-6/${bytes.length}`);
  expect([...new Uint8Array(await middle.arrayBuffer())]).toEqual([4, 5, 6, 7]);
  const open = await get("bytes=17-");
  expect([...new Uint8Array(await open.arrayBuffer())]).toEqual([18, 19, 20]);
  const suffix = await get("bytes=-2");
  expect(suffix.headers.get("content-range")).toBe(`bytes 18-19/${bytes.length}`);
  expect([...new Uint8Array(await suffix.arrayBuffer())]).toEqual([19, 20]);
  expect((await get(`bytes=${bytes.length}-`)).status).toBe(416);
});

test("GET /segments/{sha256}/source is 404 with what to do when there is no record, no file, or the file is outside the store", async () => {
  const none = await call("GET", `/segments/${"1".repeat(64)}/source`);
  expect(none.status).toBe(404);
  expect((await none.json() as { error: string }).error).toMatch(/Analyse it first/);
  const outside = join(segmentMediaStoreDirForTests(), "..", "outside.audio");
  writeFileSync(outside, bytes);
  const now = new Date().toISOString();
  db.insert(mediaSegments).values({ fileSha256: "2".repeat(64), pipelineVersion: "1", recordJson: JSON.stringify({ fileSha256: "2".repeat(64), durationSec: 1, segments: [], producedBy: { transcriptRevision: "r", modelId: "m", pipelineVersion: "1", createdAt: now } }), sourcePath: outside, createdAt: now, updatedAt: now }).run();
  expect((await call("GET", `/segments/${"2".repeat(64)}/source`)).status).toBe(404);
  expect((await call("GET", `/segments/${"A".repeat(64)}/source`)).status).toBe(400);
});
