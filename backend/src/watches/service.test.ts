// STACK-WATCH-01: the scheduler, the poll, the episode pipeline and the events, with a scripted feed fetch, a scripted `media.segments` runner
// on the real idle lane, and a clock the test moves. No network, no engines.
import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { mediaSegments, mediaWatchEpisodes, mediaWatches } from "@/db/schema";
import { __resetEventsForTests, eventsAfter } from "@/lib/events";
import { __resetJobsForTests, getJob, registerJobRunner, type Job, type JobProgress } from "@/lib/jobs";
import { SEGMENTS_JOB_KIND, segmentMediaStoreDirForTests } from "@/segments/service/service";
import { __resetSettingsForTests, updateSettings } from "@/settings";
import { __resetWatchesForTests, __trackedForTests, AUTO_RETRY_AFTER_MS, backoffMs, DETAIL_NEWEST, checkWatchNow, deleteWatch, listWatches, mirrorJobs, registerWatch, releaseTrackedWork, resumeWatches, retryEpisode, setWatchDepsForTests, stageOf, updateWatch, watchDetail, watchPollsSettled, watchTick } from "./service";

beforeAll(async () => { await import("@/app"); });

const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const MIN = 60_000;
let clock = T0;
let feedXml = "";
let feedFailure: Error | null = null;
let feedGate: Promise<void> | null = null;
let fetches = 0;
const FEED = "https://feeds.example.com/show.xml";

const feed = (items: Array<{ guid: string; date: string }>, title = "The Show") => `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title>${items.map((i) => `<item><title>Episode ${i.guid}</title><guid>${i.guid}</guid><pubDate>${i.date}</pubDate><enclosure url="https://cdn.example.com/${i.guid}.mp3" type="audio/mpeg"/></item>`).join("")}</channel></rss>`;
const ep = (n: number) => ({ guid: `ep${n}`, date: new Date(T0 - (10 - n) * 86_400_000).toUTCString() });
const episodes = (...ns: number[]) => feed(ns.map(ep));

/** What the scripted runner does for an episode address. */
type Script = (job: Job, signal: AbortSignal, progress: JobProgress) => Promise<unknown>;
const scripts = new Map<string, Script>();
const started: string[] = [];
function recordFor(url: string): { fileSha256: string } {
  const sha = Buffer.from(url).toString("hex").padEnd(64, "0").slice(0, 64);
  const now = new Date().toISOString();
  const record = { fileSha256: sha, durationSec: 60, segments: [], producedBy: { transcriptRevision: "r", modelId: "m", pipelineVersion: "1", createdAt: now }, created_at: now, hlc: "1:0:segmentsnode", provenance: "stack:media.segments" };
  db.insert(mediaSegments).values({ fileSha256: sha, pipelineVersion: "1", recordJson: JSON.stringify(record), sourcePath: "/nowhere", createdAt: now, updatedAt: now }).onConflictDoNothing().run();
  return record;
}
const finishAtOnce: Script = async (job) => recordFor((job.input as { url: string }).url);
function registerScriptedRunner(): void {
  registerJobRunner(SEGMENTS_JOB_KIND, async (job, signal, progress) => { const url = (job.input as { url: string }).url; started.push(url); return (scripts.get(url) ?? finishAtOnce)(job, signal, progress); }, { lane: { name: "idle", cap: 64 } });
}
const until = async (condition: () => boolean, what: string): Promise<void> => { const end = Date.now() + 4000; while (!condition()) { mirrorJobs(); if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await Bun.sleep(4); } };
const episodeOf = (watchId: string, guid: string) => watchDetail(watchId)!.episodes.find((e) => e.guid === guid)!;
const states = (watchId: string) => Object.fromEntries(watchDetail(watchId)!.episodes.map((e) => [e.guid, e.state]));
const watchEvents = (id: string) => eventsAfter(0).filter((e) => e.id === (id as never)).map((e) => e.data as Record<string, unknown>);

beforeEach(() => {
  __resetEventsForTests(); __resetJobsForTests(); __resetWatchesForTests(); __resetSettingsForTests(); db.delete(mediaSegments).run();
  clock = T0; feedXml = episodes(1, 2, 3); feedFailure = null; feedGate = null; fetches = 0; scripts.clear(); started.length = 0;
  setWatchDepsForTests({ now: () => clock, fetchFeed: async () => { fetches++; if (feedGate) await feedGate; if (feedFailure) throw feedFailure; return feedXml; } });
  registerScriptedRunner();
});
afterEach(() => { __resetJobsForTests(); __resetWatchesForTests(); __resetSettingsForTests(); });

describe("registering a watch", () => {
  it("is idempotent by the normalised feed address and updates the interval", () => {
    const first = registerWatch({ feedUrl: "HTTPS://Feeds.Example.com:443/show.xml#x" });
    const again = registerWatch({ feedUrl: FEED, intervalMin: 360 });
    expect(again.id).toBe(first.id);
    expect(first).toMatchObject({ feedUrl: FEED, intervalMin: 60, enabled: true, state: "idle", failCount: 0, lastError: null, lastCheckedAt: null });
    expect(again.intervalMin).toBe(360);
    expect(listWatches()).toHaveLength(1);
  });
  it("refuses an address that cannot be watched with a plain sentence", () => {
    expect(() => registerWatch({ feedUrl: "ftp://x.example/feed" })).toThrow(/Only http and https/);
  });
});

describe("the schedule", () => {
  it("polls a due watch, not a watch whose time has not come, and sets the next check one interval on", async () => {
    const watch = registerWatch({ feedUrl: FEED, intervalMin: 30 });
    await watchTick();
    expect(fetches).toBe(1);
    const after = listWatches()[0]!;
    expect(after).toMatchObject({ state: "idle", title: "The Show", lastCheckedAt: new Date(T0).toISOString(), nextCheckAt: new Date(T0 + 30 * MIN).toISOString() });
    clock = T0 + 29 * MIN; await watchTick(); expect(fetches).toBe(1);
    clock = T0 + 30 * MIN; await watchTick(); expect(fetches).toBe(2);
    void watch;
  });
  it("backs off 5 minutes, then 10, doubling to a 6 hour cap, and a good check clears it", async () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 12].map((n) => backoffMs(n) / MIN)).toEqual([5, 10, 20, 40, 80, 160, 320, 360, 360]);
    const watch = registerWatch({ feedUrl: FEED });
    feedFailure = new Error("The feed host returned HTTP 503.");
    await watchTick();
    let row = listWatches()[0]!;
    expect(row).toMatchObject({ state: "backoff", failCount: 1, nextCheckAt: new Date(T0 + 5 * MIN).toISOString() });
    expect(row.lastError).toBe("The feed host returned HTTP 503. The Stack will try again in 5 minutes.");
    clock = T0 + 4 * MIN; await watchTick(); expect(fetches).toBe(1);
    clock = T0 + 5 * MIN; await watchTick(); expect(fetches).toBe(2);
    row = listWatches()[0]!;
    expect(row).toMatchObject({ failCount: 2, nextCheckAt: new Date(T0 + 15 * MIN).toISOString() });
    feedFailure = null; clock = T0 + 15 * MIN; await watchTick();
    row = listWatches()[0]!;
    expect(row).toMatchObject({ state: "idle", failCount: 0, lastError: null, nextCheckAt: new Date(T0 + 75 * MIN).toISOString() });
    void watch;
  });
  it("puts a raw network error in plain words", async () => {
    registerWatch({ feedUrl: FEED });
    feedFailure = new Error("ECONNREFUSED 192.0.2.1:443");
    await watchTick();
    expect(listWatches()[0]!.lastError).toMatch(/^The feed host could not be reached \(.*\)\. Check the feed address and the internet connection\. The Stack will try again in 5 minutes\.$/);
  });
  it("starts no second poll while one runs, however it is asked", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    let release!: () => void;
    feedGate = new Promise<void>((resolve) => { release = resolve; });
    const tick = watchTick();
    await Bun.sleep(5);
    expect(listWatches()[0]!.state).toBe("checking");
    const second = checkWatchNow(watch.id);
    expect(second.ok && second.watch.state).toBe("checking");
    const third = watchTick();
    release();
    await Promise.all([tick, third, watchPollsSettled()]);
    expect(fetches).toBe(1);
  });
  it("does nothing while the global switch is off, and carries on when it is back on", async () => {
    registerWatch({ feedUrl: FEED });
    updateSettings({ "stack.watches.enabled": false });
    await watchTick();
    expect(fetches).toBe(0);
    expect(checkWatchNow(listWatches()[0]!.id)).toEqual({ ok: false, code: "switched_off" });
    updateSettings({ "stack.watches.enabled": true });
    await watchTick();
    expect(fetches).toBe(1);
  });
});

describe("a poll", () => {
  it("queues only the newest episode on the first check, records the rest as skipped, and says so on the feed", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", async () => new Promise(() => {}));
    await watchTick();
    expect(states(watch.id)).toEqual({ ep3: expect.stringMatching(/^(queued|downloading)$/), ep2: "skipped", ep1: "skipped" });
    expect(episodeOf(watch.id, "ep2").reason).toMatch(/older episode/i);
    expect(watchEvents("watch.checked")).toEqual([{ watchId: watch.id, feedUrl: FEED, newEpisodes: 1 }]);
    expect(watchEvents("watch.episode").map((e) => [e.guid, e.state])).toContainEqual(["ep3", "queued"]);
    expect(watchEvents("watch.episode").some((e) => e.guid === "ep2")).toBe(false);
  });
  it("honours backfill 0 and backfill 3", async () => {
    const none = registerWatch({ feedUrl: "https://feeds.example.com/none.xml", backfill: 0 });
    const three = registerWatch({ feedUrl: "https://feeds.example.com/three.xml", backfill: 3 });
    scripts.set("https://cdn.example.com/ep1.mp3", async () => new Promise(() => {}));
    scripts.set("https://cdn.example.com/ep2.mp3", async () => new Promise(() => {}));
    scripts.set("https://cdn.example.com/ep3.mp3", async () => new Promise(() => {}));
    await watchTick();
    expect(Object.values(states(none.id)).every((s) => s === "skipped")).toBe(true);
    expect(Object.values(states(three.id)).filter((s) => s !== "skipped")).toHaveLength(3);
  });
  it("queues a new guid on a later poll and keeps the old episodes as they are", async () => {
    const watch = registerWatch({ feedUrl: FEED, intervalMin: 30 });
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "ep3 ready");
    feedXml = episodes(1, 2, 3, 4);
    clock = T0 + 30 * MIN; await watchTick();
    await until(() => episodeOf(watch.id, "ep4").state === "ready", "ep4 ready");
    expect(states(watch.id)).toEqual({ ep4: "ready", ep3: "ready", ep2: "skipped", ep1: "skipped" });
    expect(watchEvents("watch.checked").map((e) => e.newEpisodes)).toEqual([1, 1]);
  });
  it("analyses at most 10 episodes that arrive at once after the first check", async () => {
    const watch = registerWatch({ feedUrl: FEED, intervalMin: 30, backfill: 0 });
    await watchTick();
    feedXml = feed(Array.from({ length: 14 }, (_, i) => ({ guid: `n${i}`, date: new Date(T0 + (i + 1) * 3600_000).toUTCString() })));
    const queuedBefore = new Set(Object.keys(states(watch.id)));
    clock = T0 + 30 * MIN;
    await watchTick();
    const fresh = watchDetail(watch.id)!.episodes.filter((e) => !queuedBefore.has(e.guid));
    expect(fresh.filter((e) => e.state === "skipped")).toHaveLength(4);
    expect(fresh.find((e) => e.state === "skipped")!.reason).toMatch(/only the newest 10/);
  });
  it("does not poll or download for a watch that is switched off, and starts again when it is switched on", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    updateWatch(watch.id, { enabled: false });
    await watchTick();
    expect(fetches).toBe(0);
    expect(checkWatchNow(watch.id)).toEqual({ ok: false, code: "paused" });
    updateWatch(watch.id, { enabled: true });
    await watchTick();
    expect(fetches).toBe(1);
  });
});

describe("an episode's pipeline", () => {
  it("mirrors the job's steps and ends ready with the file hash, announcing each change but not every percent", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    let step!: (percent: number, status: string) => void;
    let end!: () => void;
    scripts.set("https://cdn.example.com/ep3.mp3", async (job, _s, progress) => { step = (percent, status) => progress({ percent, status }); await new Promise<void>((resolve) => { end = resolve; }); return recordFor((job.input as { url: string }).url); });
    await watchTick();
    await until(() => typeof step === "function" && episodeOf(watch.id, "ep3").state === "downloading", "downloading");
    step(8, "fetching"); mirrorJobs(); expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "downloading", percent: 53 });
    step(15, "transcribing"); mirrorJobs(); expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "transcribing", percent: null });
    step(39, "transcribing"); mirrorJobs(); expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "transcribing", percent: 44 });
    step(40, "transcribing"); mirrorJobs(); expect(episodeOf(watch.id, "ep3").percent).toBe(44);
    step(85, "detecting"); mirrorJobs(); expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "detecting", percent: 50 });
    end();
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "ready");
    const done = episodeOf(watch.id, "ep3");
    expect(done).toMatchObject({ percent: 100, reason: null, fix: null });
    expect(done.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    const mine = watchEvents("watch.episode").filter((e) => e.guid === "ep3");
    expect(mine.map((e) => [e.state, e.percent])).toEqual([["queued", null], ["downloading", 0], ["downloading", 53], ["transcribing", null], ["transcribing", 44], ["detecting", 50], ["ready", 100]]);
    expect(mine.at(-1)).toEqual({ watchId: watch.id, feedUrl: FEED, guid: "ep3", state: "ready", percent: 100, fileSha256: done.fileSha256, reason: null });
  });
  it("maps the job's percent to each step", () => {
    expect(stageOf({ state: "queued", percent: 0 })).toEqual({ state: "queued", percent: null });
    expect(stageOf({ state: "running", percent: 0 })).toEqual({ state: "downloading", percent: 0 });
    expect(stageOf({ state: "running", percent: 14 })).toEqual({ state: "downloading", percent: 93 });
    expect(stageOf({ state: "running", percent: 15 })).toEqual({ state: "transcribing", percent: null });
    expect(stageOf({ state: "running", percent: 69 })).toEqual({ state: "transcribing", percent: 98 });
    expect(stageOf({ state: "running", percent: 70 })).toEqual({ state: "detecting", percent: null });
    expect(stageOf({ state: "running", percent: 100 })).toEqual({ state: "detecting", percent: 97 });
  });
  it("runs one episode at a time by default and the next when the first ends", async () => {
    const watch = registerWatch({ feedUrl: FEED, backfill: 2 });
    let end!: () => void;
    scripts.set("https://cdn.example.com/ep3.mp3", async (job) => { await new Promise<void>((resolve) => { end = resolve; }); return recordFor((job.input as { url: string }).url); });
    await watchTick();
    await until(() => started.length === 1, "first start");
    await Bun.sleep(30); mirrorJobs();
    expect(started).toEqual(["https://cdn.example.com/ep3.mp3"]);
    expect(episodeOf(watch.id, "ep2").state).toBe("queued");
    end();
    await until(() => episodeOf(watch.id, "ep2").state === "ready", "second ready");
    expect(started).toEqual(["https://cdn.example.com/ep3.mp3", "https://cdn.example.com/ep2.mp3"]);
  });
  it("hands out two at once when the setting says two (the idle lane still runs them one by one)", async () => {
    const watch = registerWatch({ feedUrl: FEED, backfill: 2 });
    updateSettings({ "stack.watches.max_concurrent": 2 });
    scripts.set("https://cdn.example.com/ep3.mp3", async () => new Promise(() => {}));
    await watchTick();
    expect(__trackedForTests().filter((t) => t.watchId === watch.id)).toHaveLength(2);
  });
  it("starts an older episode the Stack left aside when a person asks for it (retry accepts skipped)", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", finishAtOnce);
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "newest ready");
    expect(episodeOf(watch.id, "ep2").state).toBe("skipped");
    scripts.set("https://cdn.example.com/ep2.mp3", finishAtOnce);
    const started = retryEpisode(watch.id, "ep2");
    expect(started.ok).toBe(true);
    await until(() => episodeOf(watch.id, "ep2").state === "ready", "ready");
    // The finished episode still has its stored audio, so it stays refused.
    const sha = episodeOf(watch.id, "ep2").fileSha256!; const dir = segmentMediaStoreDirForTests(); mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sha}.audio`); writeFileSync(file, "audio"); db.update(mediaSegments).set({ sourcePath: file }).where(eq(mediaSegments.fileSha256, sha)).run();
    expect(retryEpisode(watch.id, "ep2")).toEqual({ ok: false, code: "not_failed" });
  });
  it("fails an episode with the job's reason and a Try again fix, and a retry runs it again", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", async () => { throw new Error("The media host returned HTTP 404."); });
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "failed", "failed");
    expect(episodeOf(watch.id, "ep3")).toMatchObject({ reason: "The media host returned HTTP 404.", percent: null, fix: { label: "Try again", action: "retry" } });
    expect(watchEvents("watch.episode").at(-1)).toMatchObject({ guid: "ep3", state: "failed", reason: "The media host returned HTTP 404." });
    expect(retryEpisode(watch.id, "nope")).toEqual({ ok: false, code: "no_episode" });
    expect(retryEpisode("nope", "ep3")).toEqual({ ok: false, code: "not_found" });
    scripts.set("https://cdn.example.com/ep3.mp3", finishAtOnce);
    const retried = retryEpisode(watch.id, "ep3");
    expect(retried.ok).toBe(true);
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "ready after retry");
    expect(episodeOf(watch.id, "ep3")).toMatchObject({ reason: null, fix: null });
  });
  it("fails an episode whose job finished without a stored result", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", async () => ({ fileSha256: "f".repeat(64) }));
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "failed", "failed");
    expect(episodeOf(watch.id, "ep3").reason).toMatch(/could not be found\. Choose Try again\.$/);
  });
  it("leaves an episode queued, not failed, when the media queue is full", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    registerJobRunner(SEGMENTS_JOB_KIND, async () => ({}), { lane: { name: "idle", cap: 0 } });
    await watchTick();
    // Queued, and it says why it has not started: a caller never shows a wait with no cause.
    expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "queued", fix: null });
    expect(episodeOf(watch.id, "ep3").reason).toMatch(/media queue is full.*starts by itself/);
    expect(__trackedForTests()).toEqual([]);
    registerScriptedRunner();
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "ready once there is room");
    expect(episodeOf(watch.id, "ep3").reason).toBeNull();
  });
  it("adds an episode the feed no longer lists from the details a person sends, and runs it like any other", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "newest ready");
    expect(retryEpisode(watch.id, "gone1")).toEqual({ ok: false, code: "no_episode" });
    expect(retryEpisode(watch.id, "gone1", { enclosureUrl: "" })).toEqual({ ok: false, code: "no_episode" });
    scripts.set("https://cdn.example.com/gone1.mp3", finishAtOnce);
    const added = retryEpisode(watch.id, "gone1", { enclosureUrl: "https://cdn.example.com/gone1.mp3", title: "Morbius LIVE!" });
    expect(added.ok).toBe(true);
    await until(() => episodeOf(watch.id, "gone1").state === "ready", "unlisted episode ready");
    expect(episodeOf(watch.id, "gone1")).toMatchObject({ title: "Morbius LIVE!", enclosureUrl: "https://cdn.example.com/gone1.mp3" });
    expect(episodeOf(watch.id, "gone1").fileSha256).toMatch(/^[0-9a-f]{64}$/);
    // A listed guid keeps its own details.
    retryEpisode(watch.id, "ep3", { enclosureUrl: "https://elsewhere.example.com/x.mp3" });
    expect(episodeOf(watch.id, "ep3").enclosureUrl).toBe("https://cdn.example.com/ep3.mp3");
  });
  it("lists an older episode a person asked for, although it is far outside the newest 50, and follows it to ready", async () => {
    // The live fault: a feed of 300 episodes, the asked-for one at place 200. The detail listed the newest 50 only, so the caller never saw it again.
    feedXml = feed(Array.from({ length: 80 }, (_, i) => ({ guid: `old${i}`, date: new Date(T0 - i * 86_400_000).toUTCString() })));
    const watch = registerWatch({ feedUrl: FEED, backfill: 1 });
    await watchTick();
    await until(() => episodeOf(watch.id, "old0").state === "ready", "newest ready");
    expect(watchDetail(watch.id)!.episodes).toHaveLength(DETAIL_NEWEST);
    expect(watchDetail(watch.id)!.episodes.some((e) => e.guid === "old70")).toBe(false);
    let end!: () => void;
    scripts.set("https://cdn.example.com/old70.mp3", async (job) => { await new Promise<void>((resolve) => { end = resolve; }); return recordFor((job.input as { url: string }).url); });
    expect(retryEpisode(watch.id, "old70").ok).toBe(true);
    await until(() => typeof end === "function", "the asked-for episode running");
    expect(watchDetail(watch.id)!.episodes).toHaveLength(DETAIL_NEWEST + 1);
    expect(episodeOf(watch.id, "old70").state).not.toBe("skipped");
    end();
    await until(() => episodeOf(watch.id, "old70").state === "ready", "the asked-for episode ready");
    expect(episodeOf(watch.id, "old70").fileSha256).toMatch(/^[0-9a-f]{64}$/);
    // Listed once, never twice, when an asked-for episode is also among the newest.
    expect(watchDetail(watch.id)!.episodes.filter((e) => e.guid === "old0")).toHaveLength(1);
  });
  it("tries a failed episode once more by itself after a pause, and never loops on one that keeps failing", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", async () => { throw new Error("The speech detector file (Silero VAD) is missing on this computer."); });
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "failed", "failed");
    clock += AUTO_RETRY_AFTER_MS - MIN;
    await watchTick();
    expect(episodeOf(watch.id, "ep3").state).toBe("failed");
    expect(started.filter((url) => url.endsWith("ep3.mp3"))).toHaveLength(1);
    // The file is back; the pause has passed: the episode runs again with nobody asking.
    scripts.set("https://cdn.example.com/ep3.mp3", async () => { throw new Error("Still broken."); });
    clock += 2 * MIN;
    await watchTick();
    await until(() => started.filter((url) => url.endsWith("ep3.mp3")).length === 2 && episodeOf(watch.id, "ep3").state === "failed", "the automatic retry");
    expect(episodeOf(watch.id, "ep3").reason).toBe("Still broken.");
    clock += 10 * AUTO_RETRY_AFTER_MS;
    await watchTick(); mirrorJobs();
    expect(started.filter((url) => url.endsWith("ep3.mp3"))).toHaveLength(2);
    // A person can still ask.
    scripts.set("https://cdn.example.com/ep3.mp3", finishAtOnce);
    expect(retryEpisode(watch.id, "ep3").ok).toBe(true);
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "ready after a person's Try again");
  });
  it("does not try a paused watch's failed episode again by itself", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", async () => { throw new Error("No."); });
    await watchTick();
    await until(() => episodeOf(watch.id, "ep3").state === "failed", "failed");
    updateWatch(watch.id, { enabled: false });
    clock += AUTO_RETRY_AFTER_MS + MIN;
    await watchTick();
    expect(episodeOf(watch.id, "ep3").state).toBe("failed");
  });
  it("fails an episode the queue refuses as unusable input", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    registerJobRunner(SEGMENTS_JOB_KIND, async () => ({}), { lane: { name: "idle", cap: 4, precheck: () => ({ reason: "bad", code: "bad_input", status: 422 }) } });
    await watchTick();
    expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "failed", fix: { action: "retry" } });
    expect(episodeOf(watch.id, "ep3").reason).toMatch(/audio link could not be used/);
  });
});

describe("stopping work", () => {
  it("deleting a watch cancels its running job, forgets its episodes and reports no failure", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    let aborted = false;
    scripts.set("https://cdn.example.com/ep3.mp3", (_job, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { aborted = true; reject(new Error("Cancelled.")); }); }));
    await watchTick();
    await until(() => __trackedForTests().length === 1 && getJob(__trackedForTests()[0]!.jobId)?.state === "running", "running");
    const jobId = __trackedForTests()[0]!.jobId;
    expect(deleteWatch(watch.id)).toBe(true);
    expect(getJob(jobId)?.state).toBe("cancelled");
    await Bun.sleep(10);
    expect(aborted).toBe(true);
    expect(__trackedForTests()).toEqual([]);
    expect(db.select().from(mediaWatchEpisodes).where(eq(mediaWatchEpisodes.watchId, watch.id)).all()).toEqual([]);
    expect(db.select().from(mediaWatches).all()).toEqual([]);
    expect(watchEvents("watch.episode").some((e) => e.state === "failed")).toBe(false);
    expect(deleteWatch(watch.id)).toBe(false);
  });
  it("deleting a watch during its poll stores nothing from that poll", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    let release!: () => void;
    feedGate = new Promise<void>((resolve) => { release = resolve; });
    const tick = watchTick();
    await Bun.sleep(5);
    deleteWatch(watch.id);
    release();
    await tick;
    expect(db.select().from(mediaWatchEpisodes).all()).toEqual([]);
    expect(watchEvents("watch.checked")).toEqual([]);
  });
  it("switching a watch off cancels its running job and puts the episode back in the queue; nothing new starts until it is back on", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", (_job, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Cancelled."))); }));
    await watchTick();
    await until(() => __trackedForTests().length === 1 && getJob(__trackedForTests()[0]!.jobId)?.state === "running", "running");
    const jobId = __trackedForTests()[0]!.jobId;
    updateWatch(watch.id, { enabled: false });
    expect(getJob(jobId)?.state).toBe("cancelled");
    expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "queued", percent: null, reason: null });
    await watchTick(); mirrorJobs();
    expect(started).toHaveLength(1);
    scripts.set("https://cdn.example.com/ep3.mp3", finishAtOnce);
    updateWatch(watch.id, { enabled: true });
    await until(() => episodeOf(watch.id, "ep3").state === "ready", "ready after switching on");
  });
  it("an orderly stop cancels the running job and puts its episode back in the queue instead of failing it", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", (_job, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("The engine stopped."))); }));
    await watchTick();
    await until(() => __trackedForTests().length === 1 && getJob(__trackedForTests()[0]!.jobId)?.state === "running", "running");
    releaseTrackedWork();
    expect(__trackedForTests()).toEqual([]);
    expect(episodeOf(watch.id, "ep3")).toMatchObject({ state: "queued", percent: null, reason: null });
  });
  it("the global switch going off cancels running work on the next tick", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    scripts.set("https://cdn.example.com/ep3.mp3", (_job, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Cancelled."))); }));
    await watchTick();
    await until(() => __trackedForTests().length === 1, "tracked");
    updateSettings({ "stack.watches.enabled": false });
    await watchTick();
    expect(__trackedForTests()).toEqual([]);
    expect(episodeOf(watch.id, "ep3").state).toBe("queued");
  });
});

describe("a restart", () => {
  it("puts an episode that was mid-work back in the queue and recomputes when each watch is next due", () => {
    const watch = registerWatch({ feedUrl: FEED, intervalMin: 60 });
    const stamp = new Date(T0).toISOString();
    db.update(mediaWatches).set({ state: "checking", lastCheckedAt: new Date(T0 - 20 * MIN).toISOString(), nextCheckAt: new Date(T0 - 1000).toISOString() }).where(eq(mediaWatches.id, watch.id)).run();
    for (const [guid, state] of [["a", "downloading"], ["b", "transcribing"], ["c", "detecting"], ["d", "ready"], ["e", "failed"], ["f", "skipped"]] as const) db.insert(mediaWatchEpisodes).values({ watchId: watch.id, guid, enclosureUrl: `https://cdn.example.com/${guid}.mp3`, title: guid, state, percent: 40, createdAt: stamp, updatedAt: stamp }).run();
    const backoff = registerWatch({ feedUrl: "https://feeds.example.com/other.xml" });
    db.update(mediaWatches).set({ state: "backoff", failCount: 3, nextCheckAt: new Date(T0 + 40 * MIN).toISOString() }).where(eq(mediaWatches.id, backoff.id)).run();
    resumeWatches();
    expect(states(watch.id)).toEqual({ a: "queued", b: "queued", c: "queued", d: "ready", e: "failed", f: "skipped" });
    expect(episodeOf(watch.id, "a").percent).toBeNull();
    expect(listWatches().find((w) => w.id === watch.id)).toMatchObject({ state: "idle", nextCheckAt: new Date(T0 + 40 * MIN).toISOString() });
    expect(listWatches().find((w) => w.id === backoff.id)).toMatchObject({ state: "backoff", nextCheckAt: new Date(T0 + 40 * MIN).toISOString() });
  });
});

describe("a database error at the start of a poll", () => {
  it("is caught, leaves the watch in backoff and never an unhandled rejection", async () => {
    const watch = registerWatch({ feedUrl: FEED });
    await watchPollsSettled();
    const spy = spyOn(db, "update").mockImplementationOnce(() => { throw new Error("database is locked"); });
    try { checkWatchNow(watch.id); await watchPollsSettled(); } finally { spy.mockRestore(); }
    const after = watchDetail(watch.id)!.watch;
    expect(after.state).toBe("backoff");
    expect(after.failCount).toBe(1);
  });
});
