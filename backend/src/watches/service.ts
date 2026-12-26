// STACK-WATCH-01 (Owner-approved 2026-11-28): the media watch service. A watch is one podcast feed address, registered by Home and kept
// anonymous: the Stack knows no person and no per-person setting. The Stack owns the schedule and the downloads. One tick loop (every
// 30 s) polls the feeds that are due, records new episodes, and hands each one to the existing `media.segments` job on the idle lane, so
// residency, queueing and the fetch rules are the ones every other media job already follows. Home reads state and adopts the stored copy.
//
// What is kept where: watches and episodes are rows in the Stack's database (they survive a restart); the running jobs are the job
// queue's (in memory), so a restart puts an episode that was mid-work back in the queue.
import { and, asc, desc, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { db } from "@/db";
import { mediaWatchEpisodes, mediaWatches } from "@/db/schema";
import { emitWatchEvent } from "@/lib/events";
import { cancelJob, getJob, submitJob, type Job } from "@/lib/jobs";
import { logger } from "@/lib/log";
import { PODCAST_ADS_SOURCE } from "@/lib/jobSource";
import { fetchFeedText, getSegments, SEGMENTS_JOB_KIND, storedCopyPath } from "@/segments/service/service";
import { settingIntent } from "@/settings";
import { newestFirst, normaliseFeedUrl, parseFeed, type FeedItem } from "./feed";

export const WATCH_INTERVALS = [30, 60, 360, 1440] as const;
export const WATCH_TICK_MS = 30_000;
export const WATCH_MIRROR_MS = 1_000;
const DEFAULT_INTERVAL_MIN = 60;
const DEFAULT_BACKFILL = 1;
const LATER_POLL_CAP = 10;
const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_CAP_MS = 6 * 3_600_000;
const DEFAULT_AGENT = "MaiPai-Stack/1";
const RUNNING_STATES = ["downloading", "transcribing", "detecting"] as const;
/** How many episodes a watch's detail lists: the newest ones, plus every episode the Stack was asked to work on (never more than the second number). */
export const DETAIL_NEWEST = 50;
const DETAIL_ASKED_CAP = 200;
/** A failed episode is tried once more by itself after this pause (a missing model file or a slow host is often mended by then), and only when it failed within the window. */
export const AUTO_RETRY_AFTER_MS = 15 * 60_000;
const AUTO_RETRY_WINDOW_MS = 7 * 86_400_000;

export type WatchState = "idle" | "checking" | "backoff";
export type EpisodeState = "queued" | "downloading" | "transcribing" | "detecting" | "ready" | "failed" | "skipped";
export interface Watch { id: string; feedUrl: string; intervalMin: number; enabled: boolean; lastCheckedAt: string | null; nextCheckAt: string; state: WatchState; failCount: number; lastError: string | null; title?: string }
export interface WatchEpisode { guid: string; enclosureUrl: string; title: string; publishedAt: string | null; state: EpisodeState; percent: number | null; fileSha256: string | null; reason: string | null; fix: { label: string; action: string } | null; updatedAt: string }

type WatchRow = typeof mediaWatches.$inferSelect;
type EpisodeRow = typeof mediaWatchEpisodes.$inferSelect;

export interface WatchDeps {
  fetchFeed: (url: string, agent: string, signal: AbortSignal) => Promise<string>;
  submit: typeof submitJob;
  cancel: typeof cancelJob;
  job: typeof getJob;
  now: () => number;
}
const realDeps = (): WatchDeps => ({ fetchFeed: fetchFeedText, submit: submitJob, cancel: cancelJob, job: getJob, now: Date.now });
export const watchDeps: WatchDeps = realDeps();
export function setWatchDepsForTests(next: Partial<WatchDeps>): void { Object.assign(watchDeps, next); }

const iso = (ms: number): string => new Date(ms).toISOString();
const nowIso = (): string => iso(watchDeps.now());

// ---------------------------------------------------------------- settings
export function watchesEnabled(): boolean { return settingIntent("stack.watches.enabled") !== false; }
function maxConcurrent(): number { const value = Number(settingIntent("stack.watches.max_concurrent")); return Number.isInteger(value) && value >= 1 ? Math.min(value, 4) : 1; }

// ---------------------------------------------------------------- shapes
function toWatch(row: WatchRow): Watch {
  return { id: row.id, feedUrl: row.feedUrl, intervalMin: row.intervalMin, enabled: row.enabled === 1, lastCheckedAt: row.lastCheckedAt, nextCheckAt: row.nextCheckAt, state: row.state as WatchState, failCount: row.failCount, lastError: row.lastError, ...(row.title ? { title: row.title } : {}) };
}
function toEpisode(row: EpisodeRow): WatchEpisode {
  return { guid: row.guid, enclosureUrl: row.enclosureUrl, title: row.title, publishedAt: row.publishedAt, state: row.state as EpisodeState, percent: row.percent, fileSha256: row.fileSha256, reason: row.reason, fix: row.state === "failed" ? { label: "Try again", action: "retry" } : null, updatedAt: row.updatedAt };
}
const watchRow = (id: string): WatchRow | undefined => db.select().from(mediaWatches).where(eq(mediaWatches.id, id)).get();
const episodeRow = (watchId: string, guid: string): EpisodeRow | undefined => db.select().from(mediaWatchEpisodes).where(and(eq(mediaWatchEpisodes.watchId, watchId), eq(mediaWatchEpisodes.guid, guid))).get();
const newestEpisodesFirst = [desc(mediaWatchEpisodes.publishedAt), asc(mediaWatchEpisodes.feedOrder), desc(mediaWatchEpisodes.createdAt)] as const;

/** The wait after a failed check: 5 minutes after the first failure, doubling each time, never more than 6 hours. */
export function backoffMs(failCount: number): number { return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failCount - 1)); }
function minutesWords(ms: number): string { const minutes = Math.round(ms / 60_000); return minutes >= 120 ? `${Math.round(minutes / 60)} hours` : minutes === 1 ? "1 minute" : `${minutes} minutes`; }
/** A feed failure as a sentence a person can act on: our own messages are already plain; a raw network error gets a frame. */
function plainFeedError(error: unknown): string {
  const text = error instanceof Error ? error.message.trim() : String(error);
  if (/^[A-Z][^]*[.]$/.test(text) && !/\b(Error|ECONN|ENOTFOUND|ETIMEDOUT)\b/.test(text)) return text;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "The feed host took too long to answer. Check that the feed address still works.";
  return `The feed host could not be reached (${text.slice(0, 120)}). Check the feed address and the internet connection.`;
}

// ---------------------------------------------------------------- live state (memory only)
const tracked = new Map<string, { watchId: string; guid: string }>();
const polling = new Map<string, Promise<void>>();
const pollAbort = new Map<string, AbortController>();
let mirrorTimer: ReturnType<typeof setInterval> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let schedulerStarted = false;
/** Episodes this run of the Stack has already tried again by itself: one automatic retry each, so a failure that will not mend is never looped. */
const autoRetried = new Set<string>();
const isTracked = (watchId: string, guid: string): boolean => { for (const entry of tracked.values()) if (entry.watchId === watchId && entry.guid === guid) return true; return false; };

// ---------------------------------------------------------------- one episode's state, one place
interface EpisodePatch { state?: EpisodeState; percent?: number | null; fileSha256?: string | null; reason?: string | null }
/** Writes an episode's change and announces it on the event feed. A change of state, reason or file always counts; a change of percent counts from two points up (the feed is never flooded). Returns whether anything was written. */
function writeEpisode(watch: { id: string; feedUrl: string }, guid: string, patch: EpisodePatch, options: { announce?: boolean } = {}): boolean {
  const before = episodeRow(watch.id, guid);
  if (!before) return false;
  const next = { state: patch.state ?? before.state, percent: patch.percent === undefined ? before.percent : patch.percent, fileSha256: patch.fileSha256 === undefined ? before.fileSha256 : patch.fileSha256, reason: patch.reason === undefined ? before.reason : patch.reason };
  const percentMoved = (before.percent === null) !== (next.percent === null) || (before.percent !== null && next.percent !== null && Math.abs(before.percent - next.percent) >= 2);
  const changed = next.state !== before.state || next.reason !== before.reason || next.fileSha256 !== before.fileSha256;
  if (!changed && !percentMoved) return false;
  db.update(mediaWatchEpisodes).set({ ...next, updatedAt: nowIso() }).where(and(eq(mediaWatchEpisodes.watchId, watch.id), eq(mediaWatchEpisodes.guid, guid))).run();
  if (options.announce !== false) emitWatchEvent("watch.episode", { watchId: watch.id, feedUrl: watch.feedUrl, guid, state: next.state, percent: next.percent, fileSha256: next.fileSha256, reason: next.reason });
  return true;
}

/** Where a running `media.segments` job is, in the episode's three steps: the job reports 0 to 14 while fetching, 15 to 69 while listening (transcribing) and 70 to 99 while finding ads. A step with no progress of its own yet reports null. */
export function stageOf(job: Pick<Job, "state" | "percent">): { state: "queued" | "downloading" | "transcribing" | "detecting"; percent: number | null } {
  if (job.state === "queued") return { state: "queued", percent: null };
  const p = Math.max(0, Math.min(99, job.percent));
  if (p < 15) return { state: "downloading", percent: Math.round((p / 15) * 100) };
  if (p < 70) return { state: "transcribing", percent: p === 15 ? null : Math.round(((p - 15) / 55) * 100) };
  return { state: "detecting", percent: p === 70 ? null : Math.round(((p - 70) / 30) * 100) };
}

function applyJob(jobId: string): void {
  const entry = tracked.get(jobId);
  if (!entry) return;
  const watch = watchRow(entry.watchId);
  if (!watch || !episodeRow(entry.watchId, entry.guid)) { tracked.delete(jobId); return; }
  const job = watchDeps.job(jobId);
  const target = { id: watch.id, feedUrl: watch.feedUrl };
  if (!job) { tracked.delete(jobId); writeEpisode(target, entry.guid, { state: "failed", percent: null, reason: "The analysis was lost before it finished. Choose Try again." }); return; }
  if (job.state === "queued" || job.state === "running" || job.state === "stalled") { const stage = stageOf(job); writeEpisode(target, entry.guid, { state: stage.state, percent: stage.percent, reason: null }); return; }
  tracked.delete(jobId);
  if (job.state === "done") {
    const sha = (job.result as { fileSha256?: unknown } | null)?.fileSha256;
    if (typeof sha === "string" && getSegments(sha)) writeEpisode(target, entry.guid, { state: "ready", percent: 100, fileSha256: sha, reason: null });
    else writeEpisode(target, entry.guid, { state: "failed", percent: null, reason: "The episode was analysed but its result could not be found. Choose Try again." });
  } else if (job.state === "cancelled") writeEpisode(target, entry.guid, { state: "failed", percent: null, reason: "The analysis was stopped before it finished. Choose Try again." });
  else writeEpisode(target, entry.guid, { state: "failed", percent: null, reason: job.reason?.trim() || "The analysis did not finish. Choose Try again." });
}

/** Copies every tracked job's progress into its episode. Runs every second while a job is tracked, on each tick, and when a job ends. */
export function mirrorJobs(): void {
  for (const jobId of [...tracked.keys()]) applyJob(jobId);
  if (!tracked.size && mirrorTimer) { clearInterval(mirrorTimer); mirrorTimer = null; }
  pumpEpisodes();
}
function startMirror(): void {
  if (mirrorTimer) return;
  mirrorTimer = setInterval(mirrorJobs, WATCH_MIRROR_MS);
  (mirrorTimer as unknown as { unref?: () => void }).unref?.();
}

// ---------------------------------------------------------------- handing episodes to the job queue
function queuedEpisodes(): Array<{ watch: WatchRow; episode: EpisodeRow }> {
  const rows = db.select({ watch: mediaWatches, episode: mediaWatchEpisodes }).from(mediaWatchEpisodes).innerJoin(mediaWatches, eq(mediaWatches.id, mediaWatchEpisodes.watchId)).where(and(eq(mediaWatchEpisodes.state, "queued"), eq(mediaWatches.enabled, 1))).orderBy(...newestEpisodesFirst).limit(50).all();
  return rows.filter((row) => !isTracked(row.watch.id, row.episode.guid));
}

/** Why a queued episode has not started, for the caller to show: the queue's own sentence, and that nothing needs doing. */
const waitReason = (refusal: { code?: string; reason?: string }): string => refusal.code === "queue_full"
  ? "The Stack's media queue is full, so this episode has not started yet. It starts by itself when there is room."
  : `This episode has not started yet: ${refusal.reason?.trim() || "the Stack could not take it just now."} The Stack tries again by itself.`;

/** A failed episode gets one automatic retry per run of the Stack, a pause after it failed. A person can still choose Try again at any time. */
function retryFailedOnce(): void {
  const now = watchDeps.now();
  const rows = db.select({ watch: mediaWatches, episode: mediaWatchEpisodes }).from(mediaWatchEpisodes).innerJoin(mediaWatches, eq(mediaWatches.id, mediaWatchEpisodes.watchId))
    .where(and(eq(mediaWatchEpisodes.state, "failed"), eq(mediaWatches.enabled, 1), lte(mediaWatchEpisodes.updatedAt, iso(now - AUTO_RETRY_AFTER_MS)), gte(mediaWatchEpisodes.updatedAt, iso(now - AUTO_RETRY_WINDOW_MS)))).all();
  for (const { watch, episode } of rows) {
    const key = `${watch.id}\n${episode.guid}`;
    if (autoRetried.has(key)) continue;
    autoRetried.add(key);
    logger.appendLine(JSON.stringify({ event: "watch.episode.auto-retry", watch: watch.id }));
    writeEpisode({ id: watch.id, feedUrl: watch.feedUrl }, episode.guid, { state: "queued", percent: null, reason: null });
  }
}

/** Starts as many queued episodes as the setting allows. Never starts one for a disabled or deleted watch, or while the global switch is off. A refusal that only means "not now" leaves the episode queued for the next pass. */
export function pumpEpisodes(): void {
  if (!watchesEnabled()) return;
  const cap = maxConcurrent();
  for (const { watch, episode } of queuedEpisodes()) {
    if (tracked.size >= cap) return;
    const input: Record<string, unknown> = { url: episode.enclosureUrl, showKey: watch.id, ...(watch.userAgent ? { fetch: { userAgent: watch.userAgent } } : {}) };
    const submitted = watchDeps.submit({ kind: SEGMENTS_JOB_KIND, caller: "dev", source: PODCAST_ADS_SOURCE, input });
    const target = { id: watch.id, feedUrl: watch.feedUrl };
    if ("refused" in submitted) {
      if (submitted.status === 422) writeEpisode(target, episode.guid, { state: "failed", percent: null, reason: "The episode's audio link could not be used. The feed may list a broken link; choose Try again once the publisher has fixed it." });
      // "Not now": the episode stays queued and says why it has not started, so a caller never shows a wait with no cause. The next pass tries again.
      else { writeEpisode(target, episode.guid, { reason: waitReason(submitted) }); return; }
      continue;
    }
    tracked.set(submitted.job.id, { watchId: watch.id, guid: episode.guid });
    startMirror();
    applyJob(submitted.job.id);
  }
}

/** Takes a watch's work back: stops its poll and its running jobs and puts running episodes back in the queue. Used when a watch is paused, deleted, or the global switch goes off. Nothing it stopped is reported as a failure. */
function holdWatch(watchId: string): void {
  pollAbort.get(watchId)?.abort();
  for (const [jobId, entry] of [...tracked.entries()]) {
    if (entry.watchId !== watchId) continue;
    tracked.delete(jobId);
    watchDeps.cancel(jobId);
    const watch = watchRow(watchId);
    if (watch) writeEpisode({ id: watch.id, feedUrl: watch.feedUrl }, entry.guid, { state: "queued", percent: null, reason: null });
  }
  const row = watchRow(watchId);
  if (row && row.state === "checking") db.update(mediaWatches).set({ state: "idle", updatedAt: nowIso() }).where(eq(mediaWatches.id, watchId)).run();
}

// ---------------------------------------------------------------- polling a feed
function ingest(row: WatchRow, items: FeedItem[]): number {
  const known = new Set(db.select({ guid: mediaWatchEpisodes.guid }).from(mediaWatchEpisodes).where(eq(mediaWatchEpisodes.watchId, row.id)).all().map((entry) => entry.guid));
  const fresh = newestFirst(items).filter((item) => !known.has(item.guid));
  const limit = row.initialised === 1 ? LATER_POLL_CAP : row.backfill;
  const now = nowIso();
  let queued = 0;
  fresh.forEach((item, index) => {
    const analyse = index < limit;
    const reason = analyse ? null : row.initialised === 1 ? `More than ${LATER_POLL_CAP} episodes arrived at once, so only the newest ${LATER_POLL_CAP} are analysed.` : `An older episode: only the newest ${limit === 1 ? "one is" : `${limit} are`} analysed when a feed is first watched.`;
    db.insert(mediaWatchEpisodes).values({ watchId: row.id, guid: item.guid, enclosureUrl: item.enclosureUrl, title: item.title, publishedAt: item.publishedAt, feedOrder: item.order, state: analyse ? "queued" : "skipped", percent: null, fileSha256: null, reason, createdAt: now, updatedAt: now }).onConflictDoNothing().run();
    if (analyse) { queued++; emitWatchEvent("watch.episode", { watchId: row.id, feedUrl: row.feedUrl, guid: item.guid, state: "queued", percent: null, fileSha256: null, reason: null }); }
  });
  return queued;
}

async function doPoll(id: string): Promise<void> {
  const controller = new AbortController();
  pollAbort.set(id, controller);
  try {
    const row = watchRow(id);
    if (!row) return;
    db.update(mediaWatches).set({ state: "checking", updatedAt: nowIso() }).where(eq(mediaWatches.id, id)).run();
    const xml = await watchDeps.fetchFeed(row.feedUrl, row.userAgent ?? DEFAULT_AGENT, controller.signal);
    const feed = parseFeed(xml);
    const current = watchRow(id);
    if (!current || controller.signal.aborted || current.enabled !== 1) return;
    const newEpisodes = ingest(current, feed.items);
    const now = watchDeps.now();
    db.update(mediaWatches).set({ state: "idle", failCount: 0, lastError: null, lastCheckedAt: iso(now), nextCheckAt: iso(now + current.intervalMin * 60_000), initialised: 1, ...(feed.title ? { title: feed.title } : {}), updatedAt: iso(now) }).where(eq(mediaWatches.id, id)).run();
    emitWatchEvent("watch.checked", { watchId: id, feedUrl: current.feedUrl, newEpisodes });
  } catch (error) {
    const current = watchRow(id);
    if (!current || controller.signal.aborted) return;
    const failCount = current.failCount + 1, wait = backoffMs(failCount), now = watchDeps.now();
    db.update(mediaWatches).set({ state: "backoff", failCount, lastError: `${plainFeedError(error).replace(/\s*$/, "")} The Stack will try again in ${minutesWords(wait)}.`, lastCheckedAt: iso(now), nextCheckAt: iso(now + wait), updatedAt: iso(now) }).where(eq(mediaWatches.id, id)).run();
    logger.appendLine(JSON.stringify({ event: "watch.poll.failed", watch: id, failCount }));
  } finally {
    pollAbort.delete(id);
  }
}

/** One poll per watch at a time: a second ask while one runs gets the running poll. Starts the queued episodes the poll found. */
function pollWatch(id: string): Promise<void> {
  const running = polling.get(id);
  if (running) return running;
  const work = doPoll(id).finally(() => { polling.delete(id); pumpEpisodes(); });
  polling.set(id, work);
  return work;
}

/** One pass of the scheduler: stop work that must not run (a paused watch, the global switch), mirror running jobs, poll what is due, start queued episodes. Resolves when the polls it started have finished. */
export async function watchTick(): Promise<void> {
  const rows = db.select().from(mediaWatches).all();
  if (!watchesEnabled()) { for (const row of rows) if (polling.has(row.id) || [...tracked.values()].some((entry) => entry.watchId === row.id)) holdWatch(row.id); return; }
  for (const row of rows) if (row.enabled !== 1 && (polling.has(row.id) || [...tracked.values()].some((entry) => entry.watchId === row.id))) holdWatch(row.id);
  mirrorJobs();
  retryFailedOnce();
  const due = db.select().from(mediaWatches).where(and(eq(mediaWatches.enabled, 1), lte(mediaWatches.nextCheckAt, nowIso()))).all().filter((row) => !polling.has(row.id));
  const started = due.map((row) => pollWatch(row.id));
  pumpEpisodes();
  await Promise.all(started);
}

// ---------------------------------------------------------------- start and restart
/** After a restart: an episode that was mid-work goes back in the queue (its job died with the process), a poll that was running is forgotten, and a watch that is not in backoff is due one interval after its last check. */
export function resumeWatches(): void {
  const now = watchDeps.now();
  for (const row of db.select().from(mediaWatches).all()) {
    for (const episode of db.select().from(mediaWatchEpisodes).where(and(eq(mediaWatchEpisodes.watchId, row.id), inArray(mediaWatchEpisodes.state, [...RUNNING_STATES]))).all()) writeEpisode({ id: row.id, feedUrl: row.feedUrl }, episode.guid, { state: "queued", percent: null, reason: null });
    const nextCheckAt = row.state === "backoff" ? row.nextCheckAt : row.lastCheckedAt ? iso(Math.max(now, Date.parse(row.lastCheckedAt) + row.intervalMin * 60_000)) : iso(now);
    db.update(mediaWatches).set({ state: row.state === "backoff" ? "backoff" : "idle", nextCheckAt, updatedAt: iso(now) }).where(eq(mediaWatches.id, row.id)).run();
  }
}

/** An orderly stop (the Stack is shutting down or updating): the running jobs are cancelled and their episodes go back in the queue, so the engines stopping under a job is never recorded as the episode failing. */
export function releaseTrackedWork(): void {
  if (mirrorTimer) { clearInterval(mirrorTimer); mirrorTimer = null; }
  for (const [jobId, entry] of [...tracked.entries()]) {
    tracked.delete(jobId);
    watchDeps.cancel(jobId);
    const watch = watchRow(entry.watchId);
    if (watch) writeEpisode({ id: watch.id, feedUrl: watch.feedUrl }, entry.guid, { state: "queued", percent: null, reason: null });
  }
}

/** Starts the scheduler (the daemon calls this once). Returns the function that stops it. */
export function startWatchScheduler(): () => void {
  resumeWatches();
  schedulerStarted = true;
  const run = (): void => { void watchTick().catch((error: unknown) => logger.appendLine(JSON.stringify({ event: "watch.tick.failed", reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }))); };
  tickTimer = setInterval(run, WATCH_TICK_MS);
  (tickTimer as unknown as { unref?: () => void }).unref?.();
  run();
  return () => { schedulerStarted = false; if (tickTimer) clearInterval(tickTimer); tickTimer = null; releaseTrackedWork(); };
}

// ---------------------------------------------------------------- what the routes use
export interface RegisterInput { feedUrl: string; intervalMin?: number; backfill?: number; userAgent?: string }
/** Registers a feed, or finds it: the same feed address (after normalising) is the same watch, and a repeat registration updates its interval. Throws a plain sentence for an address that cannot be watched. */
export function registerWatch(input: RegisterInput): Watch {
  const feedUrl = normaliseFeedUrl(input.feedUrl);
  const existing = db.select().from(mediaWatches).where(eq(mediaWatches.feedUrl, feedUrl)).get();
  const now = watchDeps.now();
  if (existing) {
    const patch: Partial<typeof mediaWatches.$inferInsert> = { updatedAt: iso(now) };
    if (input.intervalMin !== undefined && input.intervalMin !== existing.intervalMin) { patch.intervalMin = input.intervalMin; patch.nextCheckAt = existing.state === "backoff" ? existing.nextCheckAt : iso(existing.lastCheckedAt ? Math.max(now, Date.parse(existing.lastCheckedAt) + input.intervalMin * 60_000) : now); }
    if (input.userAgent !== undefined) patch.userAgent = input.userAgent;
    if (input.backfill !== undefined && existing.initialised !== 1) patch.backfill = input.backfill;
    db.update(mediaWatches).set(patch).where(eq(mediaWatches.id, existing.id)).run();
    return toWatch(watchRow(existing.id)!);
  }
  const id = crypto.randomUUID();
  db.insert(mediaWatches).values({ id, feedUrl, intervalMin: input.intervalMin ?? DEFAULT_INTERVAL_MIN, enabled: 1, backfill: input.backfill ?? DEFAULT_BACKFILL, userAgent: input.userAgent ?? null, initialised: 0, state: "idle", failCount: 0, nextCheckAt: iso(now), createdAt: iso(now), updatedAt: iso(now) }).run();
  if (schedulerStarted && watchesEnabled()) void pollWatch(id);
  return toWatch(watchRow(id)!);
}

export function listWatches(): Watch[] { return db.select().from(mediaWatches).orderBy(asc(mediaWatches.createdAt)).all().map(toWatch); }
export function watchDetail(id: string): { watch: Watch; episodes: WatchEpisode[] } | null {
  const row = watchRow(id);
  if (!row) return null;
  const newest = db.select().from(mediaWatchEpisodes).where(eq(mediaWatchEpisodes.watchId, id)).orderBy(...newestEpisodesFirst).limit(DETAIL_NEWEST).all();
  // An older episode a person asked for is outside the newest few. Whatever the Stack has queued, is working on, finished or failed is always listed,
  // so the caller that asked for it can follow it to the end (without this an asked-for older episode was never seen again by its caller).
  const listed = new Set(newest.map((episode) => episode.guid));
  const asked = db.select().from(mediaWatchEpisodes).where(and(eq(mediaWatchEpisodes.watchId, id), ne(mediaWatchEpisodes.state, "skipped"))).orderBy(...newestEpisodesFirst).limit(DETAIL_ASKED_CAP).all().filter((episode) => !listed.has(episode.guid));
  return { watch: toWatch(row), episodes: [...newest, ...asked].map(toEpisode) };
}
export function watchDetailByFeed(feedUrl: string): { watch: Watch; episodes: WatchEpisode[] } | null {
  let normalised: string;
  try { normalised = normaliseFeedUrl(feedUrl); } catch { return null; }
  const row = db.select().from(mediaWatches).where(eq(mediaWatches.feedUrl, normalised)).get();
  return row ? watchDetail(row.id) : null;
}

export function updateWatch(id: string, patch: { intervalMin?: number; enabled?: boolean }): Watch | null {
  const row = watchRow(id);
  if (!row) return null;
  const now = watchDeps.now(), set: Partial<typeof mediaWatches.$inferInsert> = { updatedAt: iso(now) };
  if (patch.intervalMin !== undefined && patch.intervalMin !== row.intervalMin) { set.intervalMin = patch.intervalMin; if (row.state !== "backoff") set.nextCheckAt = iso(row.lastCheckedAt ? Math.max(now, Date.parse(row.lastCheckedAt) + patch.intervalMin * 60_000) : now); }
  if (patch.enabled !== undefined && patch.enabled !== (row.enabled === 1)) { set.enabled = patch.enabled ? 1 : 0; if (patch.enabled) set.nextCheckAt = iso(now); }
  db.update(mediaWatches).set(set).where(eq(mediaWatches.id, id)).run();
  if (patch.enabled === false) holdWatch(id);
  else if (patch.enabled === true) pumpEpisodes();
  return toWatch(watchRow(id)!);
}

/** Stops polling, cancels the watch's running job and forgets its episode rows. The segment records and stored files, which belong to the file hash, stay. */
export function deleteWatch(id: string): boolean {
  const row = watchRow(id);
  if (!row) return false;
  holdWatch(id);
  db.delete(mediaWatchEpisodes).where(eq(mediaWatchEpisodes.watchId, id)).run();
  db.delete(mediaWatches).where(eq(mediaWatches.id, id)).run();
  return true;
}

export type CheckOutcome = { ok: true; watch: Watch } | { ok: false; code: "not_found" | "paused" | "switched_off" };
/** Check now. No overlap: while a poll runs for the watch, this returns that running state instead of starting a second poll. */
export function checkWatchNow(id: string): CheckOutcome {
  const row = watchRow(id);
  if (!row) return { ok: false, code: "not_found" };
  if (!watchesEnabled()) return { ok: false, code: "switched_off" };
  if (row.enabled !== 1) return { ok: false, code: "paused" };
  if (!polling.has(id)) void pollWatch(id);
  return { ok: true, watch: toWatch(watchRow(id)!) };
}

/** Sort place of an episode added from a person's details: after every listed one, which keeps it out of the newest-first feed order. */
const UNLISTED_FEED_ORDER = 1_000_000;
export type RetryOutcome = { ok: true; episode: WatchEpisode } | { ok: false; code: "not_found" | "no_episode" | "not_failed" };
/** Puts a failed episode back in the queue. */
export function retryEpisode(id: string, guid: string, details: { enclosureUrl?: string; title?: string } = {}): RetryOutcome {
  const row = watchRow(id);
  if (!row) return { ok: false, code: "not_found" };
  let episode = episodeRow(id, guid);
  if (!episode) {
    // The feed lists only its newest episodes, so an older one a person asked for is not here. Their own details add it, and it runs like any other.
    const url = (details.enclosureUrl ?? "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return { ok: false, code: "no_episode" };
    const now = nowIso();
    db.insert(mediaWatchEpisodes).values({ watchId: id, guid, enclosureUrl: url, title: details.title?.trim() || guid, publishedAt: null, feedOrder: UNLISTED_FEED_ORDER, state: "skipped", percent: null, fileSha256: null, reason: null, createdAt: now, updatedAt: now }).onConflictDoNothing().run();
    episode = episodeRow(id, guid);
    if (!episode) return { ok: false, code: "no_episode" };
  }
  // A failed episode is tried again, and so is one the Stack left aside as older than the newest few: a person asked for that one, so it runs now.
  // A ready episode whose stored audio was removed to make room is unusable (Home needs the exact bytes): running it again downloads the file and stores it.
  const evicted = episode.state === "ready" && !!episode.fileSha256 && storedCopyPath(episode.fileSha256) === null;
  if (episode.state !== "failed" && episode.state !== "skipped" && !evicted) return { ok: false, code: "not_failed" };
  writeEpisode({ id, feedUrl: row.feedUrl }, guid, { state: "queued", percent: null, reason: null });
  pumpEpisodes();
  return { ok: true, episode: toEpisode(episodeRow(id, guid)!) };
}

/** Resolves when every poll in flight has finished (tests and orderly shutdown). */
export async function watchPollsSettled(): Promise<void> { await Promise.all([...polling.values()]); }

export function __resetWatchesForTests(): void {
  for (const controller of pollAbort.values()) controller.abort();
  tracked.clear(); polling.clear(); pollAbort.clear(); autoRetried.clear();
  if (mirrorTimer) clearInterval(mirrorTimer); mirrorTimer = null;
  if (tickTimer) clearInterval(tickTimer); tickTimer = null;
  schedulerStarted = false;
  Object.assign(watchDeps, realDeps());
  db.delete(mediaWatchEpisodes).run(); db.delete(mediaWatches).run();
}
export function __trackedForTests(): Array<{ jobId: string; watchId: string; guid: string }> { return [...tracked.entries()].map(([jobId, entry]) => ({ jobId, ...entry })); }
