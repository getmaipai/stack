// The job queue Home's generator packages and the download routes share:
// submit, progress on the feed, cancel, result by id. The shape is the
// spec's StackJob. A generator job (image, video, music) waits in its
// role's queue, one in flight per role, and runs only once the governor
// admits it (one generator at a time across roles, the budget's say);
// a never-fit request fails with the governor's reason; a fitting request
// stays queued until memory frees or the person cancels. A download or an
// install created by another module runs as that module drives it. Until a runner is registered for a kind, a
// submit for it is refused with a reason rather than left queued.
import { currentJobSource } from "@/lib/jobSource";
import { AsyncLocalStorage } from "node:async_hooks";
import { emit } from "@/lib/events";
import { markAdultJob } from "@/lib/adultView";
import { noteComponentUse } from "@/lib/componentUse";
import { admit, forgetLoadedItem, hasWarmWorkerUnload, unloadWarmWorker, generatorsHeldByMode, getGovernorStatus, getMaxWindow, getReclaimSteps, getRunState, GovernorRules, LADDER_SHRINK_TEXT, LADDER_WAIT_TEXT, NEVER_FITS_MESSAGE, neverFitCapacityBytes, logNeverFit, liveReducedFreedBytes, peakFor, release, withdraw, type AdmissionCaller, type GovernorHandle, type GovernorRequest, type JobTier } from "@/lib/governor";
import { heavyGate, isolationRules } from "@/lib/heavyGate";
import { memoryLevel, PAUSED_LOW_MEMORY, STOPPED_FOR_MEMORY_MAX, waitingText } from "@/lib/memoryState";
import { ROLES } from "@/roles";
import { StackJob, StackJobState } from "@maipai/spec/stack/ts/stack-job.js";
import { logger } from "@/lib/log";
import { recordCall } from "@/lib/callTimes";

export const JobStateSchema = StackJobState;
export type JobState = StackJobState;
export const JobSchema = StackJob;
export type Job = StackJob;

export type JobProgress = (update: Partial<Pick<Job, "percent" | "completedBytes" | "totalBytes" | "bytesPerSecond" | "items" | "status" | "state">>) => void;
export type JobRunner = (job: Job, signal: AbortSignal, progress: JobProgress) => Promise<unknown>;

/** What a generator runner needs the governor to hold for a job: the
 * peak it expects, the model file it loads and its engine (the
 * governor's multiplier), or a measured peak. */
export interface JobMemory { requestedBytes: number; modelFileBytes?: number | null; measuredPeakBytes?: number | null; engine?: string; }
/** A refusal at submit time carries a stable code Home can branch on. */
export type JobRefusal = { reason: string; code?: string; /** 422 when the input is not acceptable (a bad path, a bad field), 503 (the default) when the Stack cannot take the job now. */ status?: 422 | 503 };
/** The idle lane (MEDIA-STACK-01): one job at a time, first in first out,
 * for work that must never compete with the household's own requests
 * (media probes, fetches, transcodes). Its rules, ported from FileTube's
 * heavyGate and pinned by tests/mediaLane.test.ts:
 * - the queue has a cap; past it a submit is refused with a reason;
 * - a cancelled queued job leaves the queue; a cancelled running job frees
 *   the lane at once, whatever its runner does with the abort;
 * - a runner that throws, rejects or never settles cannot hold the lane:
 *   the lane moves on when it settles, is cancelled, or passes its deadline. */
export interface JobLane { name: string; cap: number; deadlineMs?: (job: Job) => number; precheck?: (input: Record<string, unknown>) => JobRefusal | null; }
export interface JobRunnerOptions {
  /** A generator: queued per role and admitted through the governor. */
  generator?: { role: string; memory: (job: Job) => JobMemory; /** Higher-priority generator roles this queue waits behind before governor admission. */ queueBehind?: string[]; /** Image requests give up promptly when the governor cannot admit them. */ admissionTimeoutMs?: number };
  /** Work on an idle lane: queued first in first out, one at a time. */
  lane?: JobLane;
}

/** A runner throws this to fail its job and still hand Home a structured result (a code to branch on). */
/** What a person is told when picture, video and music work is held back for the large coding mode. Plain words: no mention of modes. */
export const REFUSED_BY_MODE_TEXT = "Home is busy with a big job right now, so pictures, videos and songs are paused. Please try again later.";
/** The status line of a job that was already waiting when the hold began. */
export const HELD_BY_MODE_TEXT = "Home is busy with a big job. This starts again when it is done.";

export class JobFailure extends Error {
  constructor(message: string, readonly result?: unknown) { super(message); }
}

interface RegisteredRunner { run: JobRunner; options: JobRunnerOptions; }

const jobs = new Map<string, Job>();
const controllers = new Map<string, AbortController>();
const runners = new Map<string, RegisteredRunner>();
/** Queued generator jobs per role, in submission order. */
const queues = new Map<string, Job[]>();
/** The generator job in flight per role, if any. */
const inFlight = new Map<string, string>();
const admitting = new Map<string, string>();
/** For each job waiting on the governor: how to take it back out so a household job of the same role can pass it (a dev or test job never holds the role's lane). */
const preemptors = new Map<string, () => void>();
const pumping = new Set<string>();
/** Queued jobs per idle lane, the job running on each lane, and the settle function that frees a running job's lane (callable once). */
const laneQueues = new Map<string, Job[]>();
const laneRunning = new Map<string, string>();
const laneSettles = new Map<string, () => void>();
const laneTimers = new Map<string, ReturnType<typeof setTimeout>>();
const KEEP_FINISHED = 200;
let queueNow = Date.now;
let queueSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let admissionWaitOverride: number | null = null;
let admissionForTests: typeof admit | null = null;
let admissionTimeoutForTests: ((ms: number, callback: () => void) => void) | null = null;

/** Test clock for the start-rule wait. */
export function __setJobQueueTimingForTests(options: { now?: () => number; sleep?: (ms: number) => Promise<void> } | null): void {
  queueNow = options?.now ?? Date.now;
  queueSleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

}


async function waitToStart(role: string): Promise<void> {
  let quietSince: number | null = null;
  let observedInteractive = false;
  while (true) {
    if (!(queues.get(role)?.length)) return;
    const interactive = heavyGate.status().interactive_in_flight > 0;
    if (interactive) observedInteractive = true;
    const level = memoryLevel();
    if (level !== "normal" || interactive) {
      quietSince = null;
      await queueSleep(25);
      continue;
    }
    if (!observedInteractive) return;
    if (quietSince === null) quietSince = queueNow();
    const remaining = isolationRules.tailMs() - (queueNow() - quietSince);
    if (remaining <= 0) return;
    await queueSleep(Math.min(25, remaining));
  }
}

async function waitForGeneratorRoles(roles: string[]): Promise<void> {
  while (roles.some((role) => (queues.get(role)?.length ?? 0) > 0 || inFlight.has(role) || admitting.has(role))) await queueSleep(25);
}

/** ISOLATION-01: the job card's stage string while the Stack has stopped the worker so a chat or voice request runs at full speed (rule S6: the existing status field, no new surface). */
export const PAUSED_FOR_CHAT = "paused: chat";
/** Running jobs that are paused, with the stage they were in (restored on resume; a stage that arrives meanwhile is remembered, not shown). */
const pausedJobs = new Map<string, { status: string }>();
export function isJobPaused(id: string): boolean { return pausedJobs.has(id); }
heavyGate.setObserver((id, paused) => {
  const job = jobs.get(id);
  if (!job || job.state !== "running") { pausedJobs.delete(id); return; }
  if (paused) { pausedJobs.set(id, { status: job.status }); touch(job, { status: PAUSED_FOR_CHAT }); return; }
  const before = pausedJobs.get(id);
  pausedJobs.delete(id);
  touch(job, { status: before?.status ?? job.status });
});

export function registerJobRunner(kind: string, runner: JobRunner, options: JobRunnerOptions = {}): void { runners.set(kind, { run: runner, options }); }
export function hasJobRunner(kind: string): boolean { return runners.has(kind); }

/** When each job actually began working (not when it was submitted), so the Activity read can say how long it has run and how long is left. Dropped when the job ends. */
const startedAtMs = new Map<string, number>();
function markStarted(id: string): void { if (!startedAtMs.has(id)) startedAtMs.set(id, Date.now()); }
/** Epoch milliseconds when the job began working, or null while it still waits (in line, or for memory). */
export function jobStartedAt(id: string): number | null { return startedAtMs.get(id) ?? null; }

function touch(job: Job, patch: Partial<Job>): Job {
  const next = { ...job, ...patch, updatedAt: new Date().toISOString() };
  jobs.set(job.id, next);
  emit({ id: "job.progress", data: { job: next.id, kind: next.kind, state: next.state, percent: next.percent, completed_bytes: next.completedBytes, total_bytes: next.totalBytes, status: next.status, position: next.position, ...(next.bytesPerSecond === undefined ? {} : { bytesPerSecond: next.bytesPerSecond }), ...(next.items === undefined ? {} : { items: next.items }), ...(heavyGate.pauseInfo(next.id) ?? {}) } });
  if (next.state === "done" || next.state === "failed" || next.state === "cancelled") {
    emit({ id: "job.done", data: { job: next.id, kind: next.kind, ok: next.state === "done", reason: next.reason } });
    // CALLTIME-LOG-01: one local record per job, written once when it first ends (never its input or result).
    if (job.state !== "done" && job.state !== "failed" && job.state !== "cancelled") {
      const now = Date.now(); const submitted = Date.parse(next.createdAt); const began = startedAtMs.get(next.id) ?? now;
      recordCall({ operation: next.kind, role: next.role ?? "none", wallMs: now - submitted, queueMs: began - submitted, frozenMs: heavyGate.frozenMs(next.id), outcome: next.state === "done" ? "ok" : next.state === "failed" ? "error" : "cancelled" });
    }
    startedAtMs.delete(next.id);
    prune();
  }
  return next;
}

function prune(): void {
  const finished = [...jobs.values()].filter((job) => job.state !== "queued" && job.state !== "running" && job.state !== "stalled" && job.state !== "paused").sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  while (finished.length > KEEP_FINISHED) { const oldest = finished.shift(); if (oldest) { jobs.delete(oldest.id); jobSources.delete(oldest.id); } }
}

/** Creates a job record for work another module drives (a download):
 * the caller reports progress with `updateJob` and finishes it. */
export function createJob(input: { kind: string; role?: string | null; totalBytes?: number; bytesPerSecond?: number; items?: Job["items"]; status?: string; input?: Record<string, unknown> | null; id?: string; state?: JobState; position?: number | null }): Job {
  const now = new Date().toISOString();
  const job: Job = { id: input.id ?? `job-${crypto.randomUUID()}`, kind: input.kind, role: input.role ?? null, state: input.state ?? "running", percent: 0, completedBytes: 0, totalBytes: input.totalBytes ?? 0, ...(input.bytesPerSecond === undefined ? {} : { bytesPerSecond: input.bytesPerSecond }), ...(input.items === undefined ? {} : { items: input.items }), status: input.status ?? "starting", position: input.position ?? null, input: input.input ?? null, result: null, reason: null, createdAt: now, updatedAt: now };
  jobs.set(job.id, job);
  if (job.state === "running") markStarted(job.id);
  if ((job.input as { audience?: unknown } | null)?.audience === "adult") markAdultJob(job.id);
  controllers.set(job.id, new AbortController());
  emit({ id: "job.progress", data: { job: job.id, kind: job.kind, state: job.state, percent: 0, completed_bytes: 0, total_bytes: job.totalBytes, status: job.status, position: job.position, ...(job.bytesPerSecond === undefined ? {} : { bytesPerSecond: job.bytesPerSecond }), ...(job.items === undefined ? {} : { items: job.items }) } });
  return job;
}

/** The signal a download driven by another module passes down, so a
 * cancel through the jobs route stops the bytes, not just the record. */
export function jobSignal(id: string): AbortSignal | undefined { return controllers.get(id)?.signal; }

export function updateJob(id: string, patch: Partial<Pick<Job, "percent" | "completedBytes" | "totalBytes" | "bytesPerSecond" | "items" | "status" | "state">>): Job | null {
  const job = jobs.get(id);
  if (!job || (job.state !== "running" && job.state !== "stalled")) return null;
  const totalBytes = patch.totalBytes ?? job.totalBytes;
  const completedBytes = patch.completedBytes ?? job.completedBytes;
  const percent = patch.percent ?? (totalBytes > 0 ? Math.min(100, Math.round((completedBytes / totalBytes) * 100)) : job.percent);
  // A stage that arrives while the worker is stopped is kept for the resume; the card keeps saying why it waits.
  const paused = pausedJobs.get(id);
  if (paused && patch.status !== undefined) { paused.status = patch.status; return touch(job, { ...patch, status: PAUSED_FOR_CHAT, totalBytes, completedBytes, percent }); }
  return touch(job, { ...patch, totalBytes, completedBytes, percent });
}

export function finishJob(id: string, outcome: { ok: true; result?: unknown } | { ok: false; reason: string; status?: string; result?: unknown }): Job | null {
  const job = jobs.get(id);
  jobCallers.delete(id);
  if (job?.state === "paused") return null;
  controllers.delete(id);
  pausedJobs.delete(id);
  pausable.delete(id);
  if (!job || (job.state !== "running" && job.state !== "queued" && job.state !== "stalled")) return null;
  // A finished picture or clip counts as use of its model family.
  if (outcome.ok && job.kind !== "component.install" && job.kind !== "model.install") { const input = job.input as { family?: unknown; model?: unknown } | null; noteComponentUse(typeof input?.family === "string" ? input.family : typeof input?.model === "string" ? input.model : job.kind.startsWith("video") ? "fastwan2-2-ti2v-5b-mlx-bf16" : job.kind.startsWith("music") ? "ace-step-1-5-turbo" : null); }
  return outcome.ok ? touch(job, { state: "done", percent: 100, status: "done", ...(job.items ? { items: job.items.map((item) => ({ ...item, completedBytes: item.totalBytes, state: "done" as const })) } : {}), result: outcome.result ?? null, position: null }) : touch(job, { state: "failed", status: outcome.status ?? "failed", ...(job.items ? { items: job.items.map((item) => item.state === "done" ? item : { ...item, state: "failed" as const }) } : {}), reason: outcome.reason, ...(outcome.result === undefined ? {} : { result: outcome.result }), position: null });
}

/** Submits work to a registered runner. A generator kind is queued for
 * its role and admitted through the governor; anything else runs at
 * once. Returns the job, or a refusal with the reason when nothing on
 * this machine can run the kind. */
export function submitJob(input: { kind: string; role?: string | null; caller?: AdmissionCaller; source?: string | null; input?: Record<string, unknown> }): { job: Job } | ({ refused: true } & JobRefusal) {
  const runner = runners.get(input.kind);
  const source = input.source === undefined ? currentJobSource() : input.source;
  const stamp = (id: string): void => { if (source) jobSources.set(id, source); };
  if (!runner) return { refused: true, reason: `No engine on this machine can run ${input.kind} jobs yet.` };
  if (runner.options.lane) {
    const lane = runner.options.lane;
    const refusal = lane.precheck?.(input.input ?? {}) ?? null;
    if (refusal) return { refused: true, ...refusal };
    const queue = laneQueues.get(lane.name) ?? [];
    laneQueues.set(lane.name, queue);
    if (queue.length >= lane.cap) return { refused: true, code: "queue_full", reason: `The ${lane.name} queue is full (${queue.length} jobs are waiting). Try again when some have finished.` };
    const job = createJob({ kind: input.kind, role: input.role ?? null, input: input.input ?? null, status: "queued", state: "queued", position: queue.length + 1 });
    jobCallers.set(job.id, input.caller ?? "household");
    stamp(job.id);
    insertByCaller(queue, job);
    void pumpLane(lane.name);
    return { job: jobs.get(job.id)! };
  }
  if (runner.options.generator && generatorsHeldByMode((input.input as { tier?: JobTier } | null)?.tier)) return { refused: true, code: "coding_mode", reason: REFUSED_BY_MODE_TEXT };
  if (runner.options.generator) {
    const role = runner.options.generator.role;
    const queue = queues.get(role) ?? [];
    queues.set(role, queue);
    const job = createJob({ kind: input.kind, role, input: input.input ?? null, status: "queued", state: "queued", position: queue.length + 1 });
    jobCallers.set(job.id, input.caller ?? "household");
    stamp(job.id);
    insertByCaller(queue, job);
    void pump(role);
    return { job: jobs.get(job.id)! };
  }
  const job = createJob({ kind: input.kind, role: input.role, input: input.input ?? null, status: "queued" });
  stamp(job.id);
  run(job, runner);
  return { job };
}

/** Who submitted each queued job (kept beside the job, never inside its input, whose shape each runner validates). An in-process submit with no caller is the household's own work; the HTTP routes always pass one (admissionCaller). */
const jobCallers = new Map<string, AdmissionCaller>();
/** The app that asked for each job (ACTIVITY-02), kept beside the job so the shared job shape does not change; dropped with the job when it is pruned. */
const jobSources = new Map<string, string>();
export function jobSource(id: string): string | null { return jobSources.get(id) ?? null; }
export function __hasJobCallerForTests(id: string): boolean { return jobCallers.has(id); }
const callerOf = (jobId: string): AdmissionCaller => jobCallers.get(jobId) ?? "household";
const runnerCaller = new AsyncLocalStorage<AdmissionCaller>();
/** The caller of the job whose runner is executing now, so a governor request a runner makes itself (the cutout and mask workers) carries the same tag. Household outside any job. */
export function currentJobCaller(): AdmissionCaller { return runnerCaller.getStore() ?? "household"; }
function insertByCaller(queue: Job[], job: Job): void {
  if (callerOf(job.id) !== "household") { queue.push(job); return; }
  const firstDevelopment = queue.findIndex((waiting) => callerOf(waiting.id) !== "household");
  if (firstDevelopment < 0) queue.push(job); else queue.splice(firstDevelopment, 0, job);
}

function run(job: Job, runner: RegisteredRunner, onSettled: () => void = () => {}): void {
  const controller = controllers.get(job.id) ?? new AbortController();
  controllers.set(job.id, controller);
  // A runner that throws before its first await fails its job like one that rejects.
  let started: Promise<unknown>;
  try { started = Promise.resolve(runnerCaller.run(callerOf(job.id), () => runner.run(jobs.get(job.id) ?? job, controller.signal, (update) => { updateJob(job.id, update); }))); } catch (error) { started = Promise.reject(error); }
  void started
    .then((result) => { if (!controller.signal.aborted) finishJob(job.id, { ok: true, result }); })
    .catch((error) => { if (!controller.signal.aborted) finishJob(job.id, { ok: false, reason: error instanceof Error ? error.message : String(error), ...(error instanceof JobFailure && error.result !== undefined ? { result: error.result } : {}), ...(error instanceof Error && (error as Error & { code?: string }).code === "never_fits" ? { status: "never_fits", result: { code: "never_fits" } } : {}) }); })
    .finally(() => { if (controllers.get(job.id) === controller) controllers.delete(job.id); onSettled(); });
}

/** Runs the next queued job of an idle lane when none is running. The lane
 * is freed exactly once per job (`settle`): when the runner settles, when
 * the job is cancelled, or when its deadline passes, whichever is first. */
function pumpLane(name: string): void {
  if (laneRunning.has(name)) return;
  const queue = laneQueues.get(name) ?? [];
  const next = queue.shift();
  if (!next) return;
  queue.forEach((job, index) => { const current = jobs.get(job.id); if (current && current.state === "queued" && current.position !== index + 1) touch(current, { position: index + 1 }); });
  const current = jobs.get(next.id);
  const runner = runners.get(next.kind);
  if (!current || current.state !== "queued") { pumpLane(name); return; }
  if (!runner?.options.lane) { finishJob(next.id, { ok: false, reason: `No runner is registered for ${next.kind} jobs.` }); pumpLane(name); return; }
  laneRunning.set(name, next.id);
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    const timer = laneTimers.get(next.id); if (timer) clearTimeout(timer);
    laneTimers.delete(next.id); laneSettles.delete(next.id);
    if (laneRunning.get(name) === next.id) laneRunning.delete(name);
    pumpLane(name);
  };
  laneSettles.set(next.id, settle);
  markStarted(next.id);
  const started = touch({ ...current, position: null }, { state: "running", status: "starting", position: null });
  const deadline = runner.options.lane.deadlineMs?.(started);
  if (deadline && deadline > 0) {
    laneTimers.set(next.id, setTimeout(() => {
      const live = jobs.get(next.id);
      if (live && live.state === "running") { controllers.get(next.id)?.abort(); finishJob(next.id, { ok: false, reason: `The job took longer than ${Math.round(deadline / 60_000)} minutes and was stopped so the next one could run.` }); }
      settle();
    }, deadline));
  }
  run(started, runner, settle);
}

/** Queue positions after a move, told on the feed like any progress. */
function renumber(role: string): void {
  const queue = queues.get(role) ?? [];
  queue.forEach((job, index) => { const current = jobs.get(job.id); if (current && current.state === "queued" && current.position !== index + 1) touch(current, { position: index + 1 }); });
}

/** Runs the next queued job of a role when none is in flight: it asks
 * the governor for room, waits on the governor's own promise when told
 * to (its poll settles it when memory frees), fails the job with the
 * governor's reason when refused or paused, and releases the admission
 * however the run ends. */
async function pump(role: string): Promise<void> {
  // A dev or test job waiting on memory never blocks a household job of the same role: it is taken back out of the governor's queue and put behind the household jobs.
  const waitingId = admitting.get(role);
  if (waitingId && callerOf(waitingId) !== "household" && queues.get(role)?.some((queued) => callerOf(queued.id) === "household")) preemptors.get(waitingId)?.();
  if (inFlight.has(role) || admitting.has(role) || pumping.has(role)) return;
  if (!(queues.get(role)?.length)) return;
  const head = queues.get(role)![0]!;
  const queueBehind = runners.get(head.kind)?.options.generator?.queueBehind ?? [];
  if (queueBehind.some((higher) => (queues.get(higher)?.length ?? 0) > 0 || inFlight.has(higher) || admitting.has(higher))) {
    pumping.add(role);
    await waitForGeneratorRoles(queueBehind);
    pumping.delete(role);
    if (queues.get(role)?.length) void pump(role);
    return;
  }
  if (heavyGate.status().interactive_in_flight > 0 || memoryLevel() !== "normal") {
    pumping.add(role);
    await waitToStart(role);
    pumping.delete(role);
    if (inFlight.has(role) || admitting.has(role)) return;
  }
  const queue = queues.get(role) ?? [];
  const next = queue.shift();
  if (!next) return;
  renumber(role);
  const current = jobs.get(next.id);
  if (!current || current.state !== "queued") { void pump(role); return; }
  admitting.set(role, next.id);
  const runner = runners.get(next.kind);
  const settle = () => { if (inFlight.get(role) === next.id) inFlight.delete(role); if (admitting.get(role) === next.id) admitting.delete(role); void pump(role); };
  if (!runner?.options.generator) { finishJob(next.id, { ok: false, reason: `No generator runs ${next.kind} jobs.` }); settle(); return; }
  jobs.set(next.id, { ...jobs.get(next.id)!, position: null });
  touch(jobs.get(next.id)!, { state: "running", status: "waiting for memory" });
  let handle: GovernorHandle;
  let preempted = false;
  const preempt = new Promise<never>((_, reject) => { preemptors.set(next.id, () => { preempted = true; reject(new Error("Waiting job stepped aside.")); }); });
  preempt.catch(() => {});
  try {
    const imagePool = role === "image" && (next.kind === "image_generation" || next.kind === "image_edit_generative");
    // MiniMax H3-Image has no warm worker (one process per picture), so it is admitted as its own burst job, not as the mflux pool.
    const h3Picture = imagePool && (next.input as { family?: string } | null)?.family === "minimax-h3-image";
    const warmWorker = imagePool && !h3Picture ? "image-pool" : role === "video" ? "video-worker" : role === "music" ? "music-worker" : role === "stems" ? "stems-worker" : null;
    const imageEdit = imagePool && !h3Picture && next.kind === "image_edit_generative";
    const tier = (next.input as { tier?: JobTier } | null)?.tier;
    const videoQuiet = role === "video" ? jobs.get(next.id)?.input as { quiet_seconds?: number; quiet_max_wait_seconds?: number | null } | null : null;
    handle = await admitJob(next.id, { id: warmWorker ?? next.id, role, class: ROLES[role as keyof typeof ROLES]?.memoryClass ?? "burst", kind: "generator", caller: callerOf(next.id), ...(tier ? { tier } : {}), ...(warmWorker ? { retainWarm: true, keepAliveSeconds: 0 } : {}), ...(imageEdit ? { poolPeakBytes: GovernorRules.imagePoolPeakBytes } : {}), ...(videoQuiet?.quiet_seconds !== undefined ? { quietSeconds: videoQuiet.quiet_seconds } : {}), ...(videoQuiet?.quiet_max_wait_seconds !== undefined ? { quietMaxWaitSeconds: videoQuiet.quiet_max_wait_seconds } : {}), ...runner.options.generator.memory(jobs.get(next.id)!) }, preempt);
    preemptors.delete(next.id);
  } catch (error) {
    preemptors.delete(next.id);
    if (preempted) { requeueAfterHousehold(role, next.id); settle(); return; }
    const neverFit = error instanceof Error && (error as Error & { code?: string }).code === "never_fits";
    finishJob(next.id, { ok: false, reason: error instanceof Error ? error.message : String(error), ...(neverFit ? { status: "never_fits", result: { code: "never_fits" } } : {}) });
    settle();
    return;
  }
  const job = jobs.get(next.id);
  if (!job || job.state !== "running") { release(handle); settle(); return; }
  admitting.delete(role);
  inFlight.set(role, next.id);
  markStarted(next.id);
  touch(job, { status: "starting" });
  run(job, runner, () => { release(handle!); settle(); });
}

/** A waiting dev or test job that stepped aside goes back to the front of the dev and test jobs, behind every household job. */
function requeueAfterHousehold(role: string, jobId: string): void {
  const job = jobs.get(jobId);
  if (!job || job.state !== "running") return;
  const queue = queues.get(role) ?? [];
  queues.set(role, queue);
  const firstDevelopment = queue.findIndex((waiting) => callerOf(waiting.id) !== "household");
  queue.splice(firstDevelopment < 0 ? queue.length : firstDevelopment, 0, job);
  touch(job, { state: "queued", status: "queued", position: null });
  renumber(role);
}

/** MAX-WAIT-REASON-01: the two queued statuses of a Max job in its window. The video route turns each into its own `phase`, so Home never has to read the sentence. */
export const MAX_DRAIN_STATUS = "Waiting for running jobs to finish before the Max job starts.";
export const MAX_WAIT_STATUS = "Waiting for the computer to finish other work before the Max job starts.";

/** The peak the governor will compute for a request, mirrored from its
 * `peakFor` so a refusal here agrees with an admission there. */
function governorPeak(request: GovernorRequest): number {
  return peakFor(request).bytes;
}

/** A governor refusal as an Error; a never-fit (at once or after the Max drain gave up) carries the code `never_fits` so the job finishes with it. */
function refusalError(reason: string): Error {
  const error = new Error(reason) as Error & { code?: string };
  if (reason === NEVER_FITS_MESSAGE) error.code = "never_fits";
  return error;
}

/** The governor's answer for one job: the handle once admitted, a
 * thrown reason when refused, or a thrown reason when the job was
 * cancelled or the Stack paused while waiting. The wait is a bare
 * await on the governor's own promise, which its poll settles when
 * memory frees; a cancel or a pause withdraws the request. */
async function admitJob(jobId: string, request: GovernorRequest, preempt: Promise<never> = new Promise<never>(() => {})): Promise<GovernorHandle> {
  // A peak the budget can never hold is refused now with the numbers,
  // not queued for memory that will not come.
  const peak = governorPeak(request);
  const controller = controllers.get(jobId);
  const answer = await (admissionForTests ?? admit)(request);
  if ("refused" in answer) { if (request.role === "image") logger.appendLine(JSON.stringify({ event: "image.admission", role: "image", decision: "refused", reason: answer.reason })); throw refusalError(answer.reason); }
  if (!("queued" in answer)) { if (request.role === "image") logger.appendLine(JSON.stringify({ event: "image.admission", role: "image", decision: "admitted", required_bytes: peak, free_bytes: getGovernorStatus().freeMemoryBytes })); return answer; }
  const admissionTimeoutMs = request.role === "image" ? admissionWaitOverride ?? runners.get(jobs.get(jobId)?.kind ?? "")?.options.generator?.admissionTimeoutMs : undefined;
  const generousAdmissionTimeoutMs = 5 * 60_000;
  const reclaimReason = (): string | null => {
    const step = getReclaimSteps(request.id).at(-1);
    if (!step) return null;
    const reasons: Record<string, string> = { pool_idle_wait: "picture model going idle", evict_pool: "picture model being unloaded", evict_idle: `${step.itemId} being unloaded`, window_drain: "video work draining", window_wait: "video work finishing", ladder_wait: "video work finishing", ladder_shrink: "video memory being reduced" };
    return reasons[step.step] ?? null;
  };
  // One `waiting` line when the wait starts, then another only when the reason changes, the free memory moves by 5 GB or 30 s have passed: never per governor tick (the status refresh runs every 100 ms).
  let lastWaitLog: { reason: string; freeGb: number; at: number } | null = null;
  const logWaiting = (reason?: string): void => {
    if (request.role !== "image") return;
    const freeGb = getGovernorStatus().freeMemoryBytes / 1_000_000_000;
    const now = Date.now();
    if (lastWaitLog && lastWaitLog.reason === (reason ?? "") && Math.abs(lastWaitLog.freeGb - freeGb) < 5 && now - lastWaitLog.at < 30_000) return;
    lastWaitLog = { reason: reason ?? "", freeGb, at: now };
    logger.appendLine(JSON.stringify({ event: "image.admission", role: "image", decision: "waiting", ...(reason ? { reason } : {}), required_bytes: peak, free_bytes: getGovernorStatus().freeMemoryBytes, position: answer.position }));
  };
  logWaiting();
  let reclaiming = false;
  const timeoutPromise = admissionTimeoutMs ? new Promise<never>((_, reject) => {
    const schedule = admissionTimeoutForTests ?? ((delay: number, callback: () => void) => { setTimeout(callback, delay); });
    const timeout = (delay: number): void => schedule(delay, () => {
      const reason = reclaimReason();
      if (reason) { reclaiming = true; logWaiting(reason); timeout(generousAdmissionTimeoutMs); return; }
      const status = getGovernorStatus();
      if (request.role === "image") logger.appendLine(JSON.stringify({ event: "image.admission", role: "image", decision: "refused", reason: "memory_wait_timeout", required_bytes: peak, free_bytes: status.freeMemoryBytes }));
      reject(new Error(`The picture engine is waiting for memory: ${ (status.freeMemoryBytes / 1_073_741_824).toFixed(1) } GB free, ${(peak / 1_073_741_824).toFixed(1)} GB needed. Close other programs or try again in a few minutes.`));
    });
    timeout(admissionTimeoutMs);
  }) : new Promise<never>(() => {});
  const refreshQueuedStatus = (): void => {
    const latest = getReclaimSteps(request.id).at(-1);
    const reason = reclaimReason();
    if (reason) { reclaiming = true; logWaiting(reason); }
    const maxWaiting = getGovernorStatus().queue.some((entry) => entry.id !== request.id && entry.tier === "max");
    const status = maxWaiting ? "A Max job is waiting for the computer. This one starts after it." : latest?.step === "pool_idle_wait" ? (latest.itemId === "video-worker" ? "Waiting for the video maker to go idle (up to 2 minutes), then making room." : "Waiting for the picture model to go idle (up to 2 minutes), then making room.") : latest?.step === "evict_pool" ? "Put the picture model away to make room." : latest?.step === "evict_idle" ? "Put an idle model away to make room." : latest?.step === "window_drain" ? MAX_DRAIN_STATUS : latest?.step === "window_wait" ? MAX_WAIT_STATUS : latest?.step === "ladder_wait" ? LADDER_WAIT_TEXT : latest?.step === "ladder_shrink" ? LADDER_SHRINK_TEXT : generatorsHeldByMode(request.tier) ? HELD_BY_MODE_TEXT : waitingText(peak, answer.position);
    if (getJob(jobId)?.status !== status) updateJob(jobId, { status });
  };
  refreshQueuedStatus();
  const statusTimer = setInterval(refreshQueuedStatus, 100);
  const signal = controller?.signal;
  let pauseTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const settled = await Promise.race([
      answer.admitted,
      timeoutPromise,
      preempt,
      signal
        ? new Promise<never>((_, reject) => {
            if (signal.aborted) { reject(new Error("Cancelled by Home.")); return; }
            signal.addEventListener("abort", () => reject(new Error("Cancelled by Home.")), { once: true });
          })
        : new Promise<never>(() => {}),
      new Promise<never>((_, reject) => {
        pauseTimer = setInterval(() => {
          if (getRunState() !== "running") { if (pauseTimer) clearInterval(pauseTimer); reject(new Error("The Stack is paused.")); }
        }, 100);
      }),
    ]);
    if ("refused" in settled) throw refusalError(settled.reason);
    if (request.role === "image") logger.appendLine(JSON.stringify({ event: "image.admission", role: "image", decision: "admitted", required_bytes: peak, free_bytes: getGovernorStatus().freeMemoryBytes }));
    return settled;
  } catch (error) {
    withdraw(request.id);
    throw error;
  } finally {
    clearInterval(statusTimer);
    if (pauseTimer) clearInterval(pauseTimer);

  }
}

export function __setAdmissionWaitForTests(ms: number | null): void { admissionWaitOverride = ms; }
export function __setAdmissionForTests(fn: typeof admit | null): void { admissionForTests = fn; }
export function __setAdmissionTimeoutForTests(fn: ((ms: number, callback: () => void) => void) | null): void { admissionTimeoutForTests = fn; }



/** Downloads the person may pause. Pause aborts the transfer and keeps the partial file; resume runs the same job again from it. */
const pausable = new Map<string, { resume: () => void; discard: () => void }>();
export function registerPausableJob(id: string, handlers: { resume: () => void; discard: () => void }): void { pausable.set(id, handlers); }
export function isPausableJob(id: string): boolean { return pausable.has(id); }

export function pauseJob(id: string): Job | null {
  const job = jobs.get(id);
  if (!job) return null;
  if (!pausable.has(id) || (job.state !== "running" && job.state !== "stalled")) return job;
  controllers.get(id)?.abort();
  controllers.delete(id);
  return touch(job, { state: "paused", status: "paused", bytesPerSecond: 0 });
}

export function resumeJob(id: string): Job | null {
  const job = jobs.get(id);
  if (!job) return null;
  const handlers = pausable.get(id);
  if (!handlers || job.state !== "paused") return job;
  controllers.set(id, new AbortController());
  const next = touch(job, { state: "running", status: "downloading" });
  handlers.resume();
  return next;
}

export function cancelJob(id: string): Job | null {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.state !== "queued" && job.state !== "running" && job.state !== "stalled" && job.state !== "paused") return job;
  const wasStopped = pausable.get(id);
  pausable.delete(id);
  if (job.role && job.state === "queued") {
    const queue = queues.get(job.role);
    if (queue) { const index = queue.findIndex((queued) => queued.id === id); if (index >= 0) queue.splice(index, 1); renumber(job.role); }
  }
  if (job.state === "queued") {
    for (const queue of laneQueues.values()) {
      const index = queue.findIndex((queued) => queued.id === id);
      if (index < 0) continue;
      queue.splice(index, 1);
      queue.forEach((waiting, at) => { const current = jobs.get(waiting.id); if (current && current.position !== at + 1) touch(current, { position: at + 1 }); });
    }
  }
  controllers.get(id)?.abort();
  controllers.delete(id);
  pausedJobs.delete(id);
  jobCallers.delete(id);
  const cancelled = touch(job, { state: "cancelled", status: "cancelled", reason: "Cancelled by Home.", position: null });
  // A running lane job frees its lane now; its runner may take a moment to stop its process, and the next job does not wait for that.
  laneSettles.get(id)?.();
  wasStopped?.discard();
  return cancelled;
}

/** The watchdog's way to stop generative work for memory. A queued job is cancelled before it starts; a running one has its signal aborted, which makes its runner stop the worker and remove its partial files (every runner cleans up in a finally). The record says plainly why. Running jobs go video first, then the rest. */
/** A job stopped for memory gives its idle worker back now: the worker is stopped when its module is loaded, and the ledger entry goes either way. A user cancel or a failure keeps the warm worker, accounted for and evictable like the picture pool. */
const WARM_WORKER_IDS: Record<string, string> = { image: "image-pool", video: "video-worker", music: "music-worker", stems: "stems-worker" };
function giveBackWarmWorker(role: string | null | undefined): void {
  const id = role ? WARM_WORKER_IDS[role] : undefined;
  if (!id) return;
  if (hasWarmWorkerUnload(id)) void unloadWarmWorker(id).catch(() => {});
  else forgetLoadedItem(id);
}

export function cancelGeneratorsForMemory(scope: "queued" | "running", reason: string, status = PAUSED_LOW_MEMORY): string[] {
  const stopped: string[] = [];
  const ids: string[] = [];
  if (scope === "queued") for (const queue of queues.values()) for (const queued of queue) ids.push(queued.id);
  else ids.push(...inFlight.values());
  if (scope === "queued") ids.push(...admitting.values());
  ids.sort((a, b) => Number(/video/i.test(jobs.get(b)?.kind ?? "")) - Number(/video/i.test(jobs.get(a)?.kind ?? "")));
  for (const id of ids) {
    const job = jobs.get(id);
    if (!job || (job.state !== "queued" && job.state !== "running" && job.state !== "stalled")) continue;
    if (scope === "queued" && job.state === "queued") {
      const queue = job.role ? queues.get(job.role) : undefined;
      const index = queue?.findIndex((queued) => queued.id === id) ?? -1;
      if (queue && index >= 0) queue.splice(index, 1);
      if (job.role) renumber(job.role);
    }
    controllers.get(id)?.abort();
    controllers.delete(id);
    pausedJobs.delete(id);
    jobCallers.delete(id);
    const maxOwner = (job.input as { tier?: string } | null)?.tier === "max";
    if (scope === "running" && maxOwner) touch(job, { state: "failed", status: STOPPED_FOR_MEMORY_MAX, reason: "Stopped: this computer got too busy. It can start again in a little while.", position: null });
    else touch(job, { state: "cancelled", status, reason, position: null });
    if (scope === "running") giveBackWarmWorker(job.role);
    stopped.push(id);
    // One running job per pass: the caller asks again if memory is still short.
    if (scope === "running") break;
  }
  return stopped;
}

/** The kind of the generator job in flight (the watchdog names it in its action log). */
export function runningGeneratorKinds(): string[] { return [...inFlight.values()].map((id) => jobs.get(id)?.kind ?? "").filter(Boolean); }
/** Queued work includes generators held by coding mode or a Max window; maintenance and memory restarts wait until all generator work is gone. */
export function generatorWorkPending(): boolean { return [...queues.values()].some((queue) => queue.length > 0) || inFlight.size > 0 || admitting.size > 0; }
/** A generator job is running now (not one waiting for admission or in a queue). */
export function generatorWorkRunning(): boolean { return inFlight.size > 0; }

/** An idle lane's depth, for the status route. */
export function laneStatus(name: string): { queued: number; running: string | null } { return { queued: laneQueues.get(name)?.length ?? 0, running: laneRunning.get(name) ?? null }; }
export function getJob(id: string): Job | null { return jobs.get(id) ?? null; }
export function listJobs(): Job[] { return [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }

/** Waits for a job to settle, up to a deadline; the job keeps running
 * past it (the caller then holds an id to come back for). */
export async function waitForJob(id: string, timeoutMs: number): Promise<Job | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const job = jobs.get(id);
    if (!job) return null;
    if (job.state === "done" || job.state === "failed" || job.state === "cancelled") return job;
    if (Date.now() >= deadline) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function __resetJobsForTests(): void {
  for (const controller of controllers.values()) controller.abort();
  for (const timer of laneTimers.values()) clearTimeout(timer);
  controllers.clear(); preemptors.clear(); pausedJobs.clear(); jobs.clear(); runners.clear(); queues.clear(); inFlight.clear(); admitting.clear(); pumping.clear();
  __setJobQueueTimingForTests(null);
  admissionWaitOverride = null; admissionForTests = null; admissionTimeoutForTests = null;
  startedAtMs.clear(); jobCallers.clear(); jobSources.clear(); laneQueues.clear(); laneRunning.clear(); laneSettles.clear(); laneTimers.clear();
}
