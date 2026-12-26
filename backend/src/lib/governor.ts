import { emit, emitGovernorWindow } from "@/lib/events";
import { roleDisabledReason, rolePriorityOf } from "@/lib/roleSwitches";
import { getMemoryReader, type MemoryPressure, type MemoryReader } from "@/lib/memory";
import { raise, resolve as resolveHealth } from "@/lib/health";
import { ROLES, ROLE_JOB_CLASS, type JobClass, PRIMARY_ROLE } from "@/roles";
import { reducedFreedBytes as tierReducedFreedBytes, tierCapBytes } from "@/lib/tiers";
import { CATEGORY_DEFS } from "@/lib/choiceCategories";
import { logger } from "@/lib/log";
import { PROFILE_IDS, templateBehavior, SMALLEST_PROFILE, workingMarginBytes } from "@/lib/profileIds";

const GB = 1_073_741_824;

/** The role of the resident host feature (the row marked residentHost, which is chat). */
export function residentHostRole() {
  return CATEGORY_DEFS.find((def) => def.residentHost)?.role ?? null;
}
/** True when the role belongs to the memory-hungry feature (the row marked memoryHungry, which is video). */
export function isMemoryHungryRole(role: string | null | undefined): boolean {
  return role !== undefined && role !== null && CATEGORY_DEFS.some((def) => def.memoryHungry && def.role === role);
}
/** The loaded resident host item (Home's chat process), by either its role or its id. */
function findResidentHost(items: Iterable<LoadedInternal>) {
  const host = residentHostRole();
  return [...items].find((item) => item.role === host || item.id === host);
}

let pollChain: Promise<void> = Promise.resolve();
let pollsInFlight = 0;

export const GovernorRules = {
  pollMs: 5_000,
  queueMax: 4,
  idleTtlSeconds: 600,
  warmEvictionGraceMs: 2 * 60_000,
  /** SPLASH-MEM-01: the least time between two chat restarts for overage while a generator job is held. */
  chatOverageRetryMs: 10 * 60_000,
  /** A Max job that waited with nothing running, nothing left to give back and no pressure this long can never pass canAdmit: it fails with never_fits and the window closes. */
  drainNeverFitMs: 3 * 60_000,
  /** QUEUE-FIT-01: a waiting job that smaller jobs have been admitted past for this long closes the way: no further job is admitted past it until it runs. */
  backfillMaxWaitMs: 10 * 60_000,
  systemLowWaterPct: 0.1,
  systemLowWaterFloorBytes: GB,
  systemSustainedPolls: 2,
  processSafetyMultiplier: 1.3,
  processMinOverageBytes: 500_000_000,
  processSustainedPolls: 3,
  /** A run's peak is written back to the store only when it rises by at
   * least this much, so a slowly filling cache is not a write per poll. */
  peakRecordStepBytes: 64 * 1_048_576,
  imagePoolPeakBytes: 29_000_000_000,
  osMarginBytes: 8 * GB,
  /** Rule Q8: only one picture may borrow this much of the working margin. */
  q8FlexBandBytes: 4 * GB,
  /** Rule Q8: free memory after a flex-band admission must stay above this floor. */
  q8FlexFloorBytes: 16 * GB,
  engineMultipliers: { "llama-server": 1.3, "mlx-serve": 1.4, oMLX: 1.4, default: 1.3 },
  /** Per template working margin, from rows/templateRows.json (workingMarginGb). */
  tiers: Object.fromEntries(PROFILE_IDS.map((id) => [id, { workingMarginBytes: workingMarginBytes(id) }])) as Record<string, { workingMarginBytes: number }>,
};

export type GovernorKind = "resident" | "jit" | "generator";
export type GovernorClass = "reserved" | "warm" | "burst";
export type GovernorTier = string;
export type JobTier = "standard" | "boost" | "max";
export type AdmissionCaller = "household" | "dev" | "test";
export type RunState = "running" | "pausing" | "paused";

export interface GovernorRequest {
  id: string;
  caller?: AdmissionCaller;
  tier?: JobTier;
  kind: GovernorKind;
  class?: GovernorClass;
  /** DEV-BUDGET-02: set only to override the role's job class (roles.ts ROLE_JOB_CLASS). */
  jobClass?: JobClass;
  role?: string;
  requestedBytes: number;
  modelFileBytes?: number | null;
  measuredPeakBytes?: number | null;
  dryRunPeakBytes?: number | null;
  headroomBytes?: number | null;
  engine?: string;
  pinned?: boolean;
  keepAliveSeconds?: number;
  pid?: number | null;
  /** A `jit` item that gives way to a generator job: while a generator waits for memory the item's unload is asked at once, and the supervisor's unload declines while the item serves a request (CODE-STACK-01 S2). */
  yieldsToGenerators?: boolean;
  /** Reuses the picture worker's single warm ledger entry between jobs. */
  retainWarm?: boolean;
  /** For an edit, reserve the two-model pool when it fits, otherwise use
   * the request's one-model peak. */
  poolPeakBytes?: number;
  /** Video-only quiet-window controls supplied by Home. */
  quietSeconds?: number;
  quietMaxWaitSeconds?: number | null;
  /** COACH-PROFILE-01: the coding feature's shared memory hold (lib/codingTier.ts). `max` opens the Max window when it is admitted. */
  codingLevel?: "boost" | "max";
}

export interface GovernorHandle {
  id: string;
  tier?: JobTier;
  kind: GovernorKind;
  class?: GovernorClass;
  requestedBytes: number;
  token?: number;
  retainWarm?: boolean;
}

export interface GovernorLoadedModel {
  id: string;
  tier?: JobTier;
  kind: GovernorKind;
  class: GovernorClass;
  peakBytes: number;
  measured: boolean;
  /** SPLASH-MEM-01: the process's latest live reading (its whole tree), null until its watch read it; growth past `peakBytes` is overage the admission counts. */
  liveBytes: number | null;
  lastUsedAt: string;
  idleTtlSeconds: number;
  pinned: boolean;
  pid: number | null;
}

export interface GovernorStatus {
  totalMemoryBytes: number;
  capBytes: number;
  freeMemoryBytes: number;
  availablePercent: number;
  pressure: MemoryPressure;
  memoryReadingDegraded: boolean;
  tier: GovernorTier;
  marginBytes: number;
  /** DEV-BUDGET-01: bytes development work keeps back right now (0 when no dev launcher runs). */
  loaded: GovernorLoadedModel[];
  queue: Array<{ id: string; position: number; kind: GovernorKind; class: GovernorClass; tier?: JobTier; caller: AdmissionCaller }>;
}

/** `backfill`: a smaller job was admitted past a waiting one. `backfill_closed`: a job that fits was held because a waiting one has been passed too long. */
export type DecisionReasonCode = "coding_mode" | "max_window" | "backfill" | "backfill_closed";
export interface GovernorDecision { at: string; decision: string; reason: string; model: string; caller?: AdmissionCaller; reasonCode?: DecisionReasonCode; }

interface LoadedInternal extends GovernorLoadedModel {
  /** Which admission this entry is: a release or an eviction removes
   * only its own entry, never a newer admission under the same id. */
  token: number;
  evicting: boolean;
  /** The runaway watch's baseline: this process's own reading after its
   * post-load check, plus headroom. Null until that reading exists; a
   * figure stored by an earlier run (another context, another definition)
   * never arms the watch. */
  peakBaselineBytes: number | null;
  /** The largest healthy reading of this run, and the last one written
   * back through `onPeak`. */
  runPeakBytes: number;
  recordedPeakBytes: number;
  headroomBytes: number;
  processBreaches: number;
  grewRaised: boolean;
  keepAliveSeconds: number;
  yieldsToGenerators: boolean;
  role: string | null;
}

interface GovernorTuning {
  pollMs: number;
  idleTtlSeconds: number;
  queueMax: number;
  drainNeverFitMs: number;
  backfillMaxWaitMs: number;
  systemLowWaterPct: number;
  systemLowWaterFloorBytes: number;
  systemSustainedPolls: number;
  processSafetyMultiplier: number;
  processMinOverageBytes: number;
  processSustainedPolls: number;
  peakRecordStepBytes: number;
  osMarginBytes: number;
}

let tuning: GovernorTuning = { ...GovernorRules, tiers: undefined as never, engineMultipliers: undefined as never } as unknown as GovernorTuning;
let activeTier: GovernorTier = SMALLEST_PROFILE;
let totalMemoryBytes = 0;
let metalCapBytes: number | null = null;
let budgetPercent = 100;
let freeMemoryBytes = 0;
let availablePercent = 0;
let pressure: MemoryPressure = "normal";
let pressurePolls = 0;
let memoryReadingDegraded = false;
let lastDegradedProbeError: string | null = null;
let runState: RunState = "running";
/** An item's own idle limit in seconds, in place of the governor-wide one: the coding engine's keep-warm setting (CODE-STACK-01 S2). */
const idleTtlOverrides = new Map<string, number>();
const loaded = new Map<string, LoadedInternal>();
type QueuedEntry = { request: GovernorRequest; settled: boolean; headSince: number | null; queuedAt: number; passedOver: boolean; closedLogged: boolean; admitted: Promise<GovernorHandle | { refused: true; reason: string }>; resolve: (result: GovernorHandle | { refused: true; reason: string }) => void };
const queue: QueuedEntry[] = [];
const refusalCounts = new Map<string, number>();
const decisions: GovernorDecision[] = [];
type ReclaimStep = { at: number; step: "pool_idle_wait" | "evict_pool" | "evict_idle" | "window_drain" | "window_wait" | "restart_chat" | "ladder_shrink" | "ladder_wait"; itemId: string; bytes: number };
const reclaimSteps = new Map<string, ReclaimStep[]>();
let maxWindow: { state: "none" | "draining" | "open"; ownerId: string | null; since: number | null } = { state: "none", ownerId: null, since: null };
export function getMaxWindow(): typeof maxWindow { return { ...maxWindow }; }
export function getReclaimSteps(requestId: string): ReclaimStep[] { return [...(reclaimSteps.get(requestId) ?? [])]; }
export function __setReclaimStepForTests(requestId: string, step: ReclaimStep["step"], itemId = "video"): void { reclaim(requestId, step, itemId, 0); }
function reclaim(requestId: string, step: ReclaimStep["step"], itemId: string, bytes: number, at = Date.now()): void { const rows = reclaimSteps.get(requestId) ?? []; if (rows.at(-1)?.step === step && rows.at(-1)?.itemId === itemId) return; rows.push({ at, step, itemId, bytes }); reclaimSteps.set(requestId, rows); }
/** TIER-ROUTES-01: the Stack's own reaction to the Max window (the Reduced chat swap). `needsReduced` is decided from the computer's real
 * memory (MAX-LIVE-01): true only when, after every idle model with a measured footprint is given back, the job still would not fit in what is
 * actually available now. `needsMoreThanStandard` stays as the old static test (the job's catalogued peak against the Standard share of the tier
 * room); it decides `needsReduced` only when no live reading exists (`basis: "static"`). */
export interface MaxWindowChange { state: "draining" | "open" | "closed"; ownerId: string | null; needsMoreThanStandard: boolean; needsReduced: boolean; basis: "live" | "static" }
let maxWindowHook: ((change: MaxWindowChange) => void) | null = null;
export function setMaxWindowHook(hook: ((change: MaxWindowChange) => void) | null): void { maxWindowHook = hook; }

/** MAX-LIVE-01: what the Max job needs against what the computer can really give it. Real means the memory reader's available figure (free
 * pages plus the cache the kernel gives back, so what other programs hold is already taken out of it) less the tier's working margin, plus
 * the footprint of idle loaded models that were measured (a ledger guess is never counted as room to give back). */
export interface ReducedNeed { basis: "live" | "static"; needed: boolean; requiredBytes: number; roomBytes: number; shortfallBytes: number; availableBytes: number; giveBackBytes: number }
/** A shortfall must be seen on this many looks in a row (queue time, then each poll) before Reduced is entered. */
export const REDUCED_SUSTAINED_LOOKS = 2;
/** A look clears the count only when the room beats the need by this much, so a reading that hovers at the edge does not reset it. */
export const REDUCED_CLEAR_BAND_BYTES = 1 * GB;
let reducedWatch: { ownerId: string | null; looks: number; tripped: boolean; last: ReducedNeed | null } = { ownerId: null, looks: 0, tripped: false, last: null };
export function getReducedNeed(): { ownerId: string | null; looks: number; tripped: boolean; last: ReducedNeed | null } { return { ...reducedWatch }; }
export function liveReadingAvailable(): boolean { return !memoryReadingDegraded && totalMemoryBytes > 0; }
export function reducedNeedFor(request: GovernorRequest): ReducedNeed {
  const requiredBytes = peakFor(request).bytes;
  if (!liveReadingAvailable()) {
    const needed = requiredBytes > tierCapBytes("standard", tierRoomBytes());
    return { basis: "static", needed, requiredBytes, roomBytes: 0, shortfallBytes: 0, availableBytes: 0, giveBackBytes: 0 };
  }
  const giveBackBytes = [...loaded.values()].filter((item) => item.class !== "reserved" && !item.pinned && item.measured && item.id !== request.id).reduce((sum, item) => sum + item.peakBytes, 0);
  const real = freeMemoryBytes + giveBackBytes - workingMargin();
  const budget = effectiveCapBytes() - (loadedBytes() + overageBytes() - giveBackBytes);
  const roomBytes = Math.max(0, Math.min(real, budget));
  return { basis: "live", needed: roomBytes < requiredBytes, requiredBytes, roomBytes, shortfallBytes: Math.max(0, requiredBytes - roomBytes), availableBytes: freeMemoryBytes, giveBackBytes };
}
/** One look at the Max job. The static fallback decides at once; a live reading must see the shortfall on `REDUCED_SUSTAINED_LOOKS` looks in a row. */
function lookAtReducedNeed(request: GovernorRequest): boolean {
  if (reducedWatch.ownerId !== request.id) reducedWatch = { ownerId: request.id, looks: 0, tripped: false, last: null };
  const need = reducedNeedFor(request);
  reducedWatch.last = need;
  if (need.basis === "static") { reducedWatch.tripped = need.needed; return reducedWatch.tripped; }
  if (need.needed) reducedWatch.looks++;
  else if (need.roomBytes >= need.requiredBytes + REDUCED_CLEAR_BAND_BYTES) reducedWatch.looks = 0;
  if (reducedWatch.looks >= REDUCED_SUSTAINED_LOOKS) reducedWatch.tripped = true;
  return reducedWatch.tripped;
}
function notifyMaxWindow(state: MaxWindowChange["state"], ownerId: string | null, request?: GovernorRequest): void {
  try {
    if (state === "closed" || !request) { reducedWatch = { ownerId: null, looks: 0, tripped: false, last: null }; maxWindowHook?.({ state, ownerId, needsMoreThanStandard: false, needsReduced: false, basis: liveReadingAvailable() ? "live" : "static" }); return; }
    const look = state === "draining" || !liveReadingAvailable(); // an admitted job already fit the real memory; only a latched shortfall carries to "open"
    // While the coding feature holds memory, chat keeps its model: its process is the coder's.
    const needsReduced = !codingModeActive && (look ? lookAtReducedNeed(request) : reducedWatch.ownerId === request.id && reducedWatch.tripped);
    const basis = reducedWatch.last?.basis ?? (liveReadingAvailable() ? "live" : "static");
    maxWindowHook?.({ state, ownerId, needsMoreThanStandard: peakFor(request).bytes > tierCapBytes("standard", tierRoomBytes()), needsReduced, basis });
  } catch { /* the window never fails because of the hook */ }
}
function windowEvent(data: { state: "open" | "closed"; owner: string | null; tier: "max" }, request?: GovernorRequest): void { emitGovernorWindow(data); notifyMaxWindow(data.state, data.owner, request); }
function closeMaxWindow(): void { if (maxWindow.state === "none") return; reducedSwapFailed = false; drainStuck = null; maxWindow = { state: "none", ownerId: null, since: null }; windowEvent({ state: "closed", owner: null, tier: "max" }); }

let drainStuck: { ownerId: string; since: number } | null = null;
function evictionPendingNow(): boolean { return [...loaded.values()].some((item) => item.evicting); }
/** True once the Max owner has waited `drainNeverFitMs` with nothing that can still help (see drainCanStillBeHelped), normal pressure and an open gate: whatever the Reduced step, the video shrink and the warm-pool eviction could give back has been given, and canAdmit still refuses. Any other reason to wait, `draining` included, resets the clock. */
function drainIsStuck(owner: QueuedEntry, canStillBeHelped: boolean, now: number): boolean {
  const blockedByOther = canStillBeHelped || pressure !== "normal" || memoryReadingDegraded || codingModeActive || !gateVerdict(owner.request, peakFor(owner.request).bytes).ok;
  if (blockedByOther) { drainStuck = null; return false; }
  if (!drainStuck || drainStuck.ownerId !== owner.request.id) drainStuck = { ownerId: owner.request.id, since: now };
  return now - drainStuck.since >= tuning.drainNeverFitMs;
}
/** Set by the Max window's Reduced step when the chat swap failed for good (a refusal, not "a chat turn is running, try again"). Cleared when the window closes or a swap succeeds. */
let reducedSwapFailed = false;
export function setReducedSwapFailed(failed: boolean): void { reducedSwapFailed = failed; }
/** Whether anything can still free memory for the draining Max job, recomputed from the ledger each look: chat that can still go to Reduced (its swap retries while a chat turn runs), a video chat-window shrink not yet done, a running generator, a busy item (reserved chat included), a pinned jit item, an eviction in flight or an idle item the ladder still gives back. The never-fit clock runs only while this is false. */
function drainCanStillBeHelped(owner: QueuedEntry, busy: (id: string) => boolean, shrinkPending: boolean, now: number): boolean {
  if (!reducedSwapFailed && liveReducedFreedBytes() > 0) return true;
  if (shrinkPending) return true;
  // SHRINK-LADDER-01: a ladder step still to take (or one in flight) that would make the job fit keeps the never-fit clock stopped.
  if (ladderActive() && (ladderBusy || (ladderSteps().length > 0 && ladderCanFit(owner.request)))) return true;
  for (const item of loaded.values()) {
    if (item.kind === "generator" || item.evicting || busy(item.id)) return true;
    if (item.pinned && item.class !== "reserved") return true;
  }
  const left = reclaimableItems(busy, now);
  return left.items.length > 0 || left.heldForGraceBytes > 0;
}
/** The draining Max job can never pass canAdmit: fail it with never_fits (plain words, one ledger log), drop it from the queue and close the window so chat returns to its full model. */
function failDrainNeverFits(owner: QueuedEntry): void {
  drainStuck = null;
  const at = queue.indexOf(owner);
  if (at >= 0) queue.splice(at, 1);
  logNeverFit(owner.request, neverFitCapacityBytes(owner.request, 0));
  decide("Refused", NEVER_FITS_MESSAGE, owner.request.id, "max_window", owner.request.caller);
  owner.settled = true;
  reclaimSteps.delete(owner.request.id);
  closeMaxWindow();
  owner.resolve({ refused: true, reason: NEVER_FITS_MESSAGE });
}
const warmWorkerUnloads = new Map<string, () => boolean | Promise<boolean>>();

/** The image worker is managed by its service, not the role supervisor.
 * Its stable warm item still uses the governor's normal eviction path. */
export function setWarmWorkerUnload(id: string, unload: (() => boolean | Promise<boolean>) | null): void { if (unload) warmWorkerUnloads.set(id, unload); else warmWorkerUnloads.delete(id); }

const initialMemory = getMemoryReader().read();
totalMemoryBytes = initialMemory.totalBytes;
freeMemoryBytes = initialMemory.freeBytes;
availablePercent = initialMemory.availablePercent;
pressure = initialMemory.pressure;

function nowIso(): string {
  return new Date().toISOString();
}

let codingModeActive = false;
export function setCodingModeActive(active: boolean): void { const wasActive = codingModeActive; codingModeActive = active; if (wasActive && !active) admitFromQueue(); }
// ---- COACH-PROFILE-01: the coding feature's memory hold ----
const CODING_HOLD_PREFIX = "coding-tier:";
/** The id the shared coding hold is admitted under. */
export const codingHoldId = (n: number): string => `${CODING_HOLD_PREFIX}${n}`;
export const isCodingHoldId = (id: string): boolean => id.startsWith(CODING_HOLD_PREFIX);
const codingWindow = (): boolean => maxWindow.ownerId !== null && isCodingHoldId(maxWindow.ownerId);
/** The working room Boost holds on this computer, from its template row; null where the template has no coding model. */
export function codingBoostBytes(): number | null { const gb = templateBehavior(activeTier).codingBoostGb; return gb ? gb * GB : null; }
const opensMaxWindow = (request: GovernorRequest): boolean => request.codingLevel === "max" || (request.tier === "max" && request.caller !== "dev" && request.caller !== "test");
function openMaxWindow(request: GovernorRequest): void {
  maxWindow = { state: "open", ownerId: request.id, since: Date.now() };
  // A coding hold never asks for Reduced chat: chat's process is the coder's.
  windowEvent({ state: "open", owner: request.id, tier: "max" }, request.codingLevel ? undefined : request);
}
/** A household Max job that was waiting behind a coding window gets its own draining window back. */
function reopenDrain(): void {
  if (maxWindow.state !== "none") return;
  const waiting = queue.find((entry) => !entry.settled && entry.request.tier === "max" && entry.request.caller !== "dev" && entry.request.caller !== "test");
  if (!waiting) return;
  maxWindow = { state: "draining", ownerId: waiting.request.id, since: Date.now() };
  notifyMaxWindow("draining", waiting.request.id, waiting.request);
}
/** Moves the coding hold between Boost and Max. Max stays Boost sized while another Max job has the window; the next look tries again. */
export function setCodingLevel(id: string, level: "boost" | "max"): void {
  const queued = queue.find((entry) => !entry.settled && entry.request.id === id);
  if (queued) { queued.request.codingLevel = level; return; }
  const item = loaded.get(id);
  if (!item) return;
  if (level === "max" && maxWindow.state === "none") openMaxWindow({ id, kind: "generator", requestedBytes: item.peakBytes, codingLevel: "max" });
  else if (level === "boost" && maxWindow.ownerId === id) { closeMaxWindow(); admitFromQueue(); reopenDrain(); }
}
/** Sizes the coding hold to what can be spared now: at Max everything, at Boost its working room, and never past the OS margin
 * (the budget side) or the working margin (the free memory side). Returns the bytes held, or null when the hold is not loaded. */
export function fitCodingHold(id: string): number | null {
  const item = loaded.get(id);
  if (!item) return null;
  const spare = Math.max(0, Math.min(effectiveCapBytes() - (loadedBytes() - item.peakBytes) - overageBytes(), freeMemoryBytes - workingMargin()));
  const target = maxWindow.ownerId === id ? spare : Math.min(codingBoostBytes() ?? 0, spare);
  const growth = target - item.peakBytes;
  if (growth <= 0 || (pressure === "normal" && !memoryReadingDegraded && gateVerdict({ id, kind: "generator", requestedBytes: target }, growth).ok)) item.peakBytes = target;
  if (growth < 0) admitFromQueue();
  return item.peakBytes;
}

const isBoostOrMax = (tier: JobTier | undefined): boolean => tier === "boost" || tier === "max";
/** True while the large coding mode (the Max chat lease) holds a job back. It holds only Boost and Max generators; a Standard one follows the ordinary memory-fit rules (QUEUE-FIT-01). */
export function generatorsHeldByMode(tier?: JobTier): boolean { return codingModeActive && isBoostOrMax(tier); }
function heldByCodingMode(request: GovernorRequest): boolean { return request.kind === "generator" && generatorsHeldByMode(request.tier); }

function decide(decision: string, reason: string, model: string, reasonCode?: DecisionReasonCode, caller?: AdmissionCaller): void {
  decisions.unshift({ at: nowIso(), decision, reason, model, ...(caller ? { caller } : {}), ...(reasonCode ? { reasonCode } : {}) });
  if (decisions.length > 200) decisions.length = 200;
}

function requestClass(request: GovernorRequest): GovernorClass {
  return request.class ?? ROLES[request.role as keyof typeof ROLES]?.memoryClass ?? ROLES[request.id as keyof typeof ROLES]?.memoryClass ?? (request.kind === "resident" ? "reserved" : request.kind === "jit" ? "warm" : "burst");
}

function taggedRequest(request: GovernorRequest): GovernorRequest {
  return { ...request, caller: request.caller ?? "household", class: requestClass(request) };
}

export function setMetalCapBytes(bytes: number | null): void { metalCapBytes = bytes; }
function effectiveCapBytes(): number {
  const osCap = Math.max(0, totalMemoryBytes - tuning.osMarginBytes);
  return metalCapBytes === null ? osCap : Math.min(osCap, metalCapBytes);
}
export function defaultModelBudgetBytes(): number { return Math.min(Math.max(0, Math.floor(totalMemoryBytes * budgetPercent / 100) - GovernorRules.osMarginBytes), metalCapBytes ?? Number.POSITIVE_INFINITY); }
export function setGovernorMemorySettings(values: { budgetPercent?: number; systemLowWaterPct?: number; systemLowWaterFloorBytes?: number; systemSustainedPolls?: number; shrinkLadder?: boolean }): void {
  if (values.shrinkLadder !== undefined) ladderEnabled = values.shrinkLadder;
  if (values.budgetPercent !== undefined && Number.isFinite(values.budgetPercent)) {
    budgetPercent = Math.min(100, Math.max(1, values.budgetPercent));
    tuning.osMarginBytes = Math.max(0, totalMemoryBytes - Math.floor(totalMemoryBytes * budgetPercent / 100)) + GovernorRules.osMarginBytes;
  }
  if (values.systemLowWaterPct !== undefined) tuning.systemLowWaterPct = values.systemLowWaterPct;
  if (values.systemLowWaterFloorBytes !== undefined) tuning.systemLowWaterFloorBytes = values.systemLowWaterFloorBytes;
  if (values.systemSustainedPolls !== undefined) tuning.systemSustainedPolls = values.systemSustainedPolls;
}
export function getGovernorDecisions(): GovernorDecision[] { return [...decisions]; }

let nextToken = 1;
let flexBandBorrowerToken: number | null = null;
function loadedItemFor(request: GovernorRequest): LoadedInternal {
  const peak = peakFor(request);
  return {
    token: nextToken++,
    evicting: false,
    id: request.id,
    ...(request.tier ? { tier: request.tier } : {}),
    kind: request.kind,
    class: requestClass(request),
    peakBytes: peak.bytes,
    measured: peak.measured,
    liveBytes: null,
    lastUsedAt: nowIso(),
    idleTtlSeconds: idleTtlOverrides.get(request.id) ?? tuning.idleTtlSeconds,
    pinned: request.pinned ?? false,
    pid: request.pid ?? null,
    peakBaselineBytes: null,
    runPeakBytes: 0,
    recordedPeakBytes: 0,
    headroomBytes: request.headroomBytes ?? 0,
    processBreaches: 0,
    grewRaised: false,
    keepAliveSeconds: request.kind === "generator" ? 0 : request.keepAliveSeconds ?? 0,
    yieldsToGenerators: request.kind === "jit" && request.yieldsToGenerators === true,
    role: request.role ?? null,
  };
}

/** Sets (or, with null, clears) one item's own idle limit. The item is evicted exactly `seconds` after its last touch (the poll checks every `pollMs`), counted from the last request's end. It applies to the item already loaded and to the next admission. */
export function setIdleTtlSeconds(id: string, seconds: number | null): void {
  if (seconds === null) idleTtlOverrides.delete(id); else idleTtlOverrides.set(id, Math.max(1, Math.floor(seconds)));
  const item = loaded.get(id);
  if (item) item.idleTtlSeconds = idleTtlOverrides.get(id) ?? tuning.idleTtlSeconds;
}

/** SPLASH-MEM-01: bytes loaded items hold beyond what they were admitted for (each item's live reading less its peak, never
 * below zero). The free-memory side of every admission already sees this growth through the kernel; the budget side did not, and
 * nothing named which item had grown, so a chat engine that had doubled sat behind "reserved" while a song waited. */
export function overageBytes(): number {
  return [...loaded.values()].reduce((sum, item) => sum + Math.max(0, (item.liveBytes ?? 0) - item.peakBytes), 0);
}
function overageOf(id: string): number {
  const item = loaded.get(id);
  return item ? Math.max(0, (item.liveBytes ?? 0) - item.peakBytes) : 0;
}

/** What a new admission could use right now without evicting anything: the model budget less what is loaded (and the overage loaded items have grown by), and the free memory less the tier's working margin; whichever is smaller. */
export function admissionRoomBytes(): number {
  return Math.max(0, Math.min(effectiveCapBytes() - loadedBytes() - overageBytes(), freeMemoryBytes - workingMargin()));
}

/** Whether a request fits with every non-reserved item removed. */
export function fitsEver(request: GovernorRequest): boolean {
  const peakBytes = peakFor(request).bytes;
  const reservedBytes = [...loaded.values()].filter((item) => item.class === "reserved").reduce((sum, item) => sum + item.peakBytes, 0);
  const modelRoom = Math.max(0, effectiveCapBytes() - reservedBytes);
  const workingRoom = Math.max(0, totalMemoryBytes - reservedBytes - workingMargin());
  return peakBytes <= modelRoom && peakBytes <= workingRoom;
}

/** The room a level is sized from. `resident` is the model budget less every reserved item (the chat set as loaded), within the
 * working margin. `max` (TIER-ROOM-01) is that room plus what Reduced would give back, through tierCapBytes("max"): the one place
 * the Max arithmetic lives. Standard and Boost are fractions of the resident room; Max is sized from the Max room everywhere. */
export function tierRoomBytes(mode: "resident" | "max" = "resident"): number {
  const resident = residentRoomBytes();
  return mode === "max" ? tierCapBytes("max", resident, reducedRoomBytes()) : resident;
}
function residentRoomBytes(): number {
  const reservedBytes = [...loaded.values()].filter((item) => item.class === "reserved").reduce((sum, item) => sum + item.peakBytes, 0);
  // effectiveCapBytes() already carries the budget: the OS margin grows by the share outside it (setGovernorMemorySettings).
  return Math.max(0, Math.min(effectiveCapBytes() - reservedBytes, totalMemoryBytes - reservedBytes - workingMargin()));
}
/** TIER-ROOM-01: the bytes Reduced would free for a Max job on top of the resident room. The live ledger decides while chat is
 * loaded (its measured peak less the Reduced chat peak, voice likewise); before chat has loaded the profile's catalogued Standard
 * less Reduced peaks stand in. Never more than the room with no reservation at all: a figure above that would promise memory the
 * computer does not have. */
export function reducedRoomBytes(): number {
  const resident = residentRoomBytes();
  const chat = findResidentHost(loaded.values());
  const freed = chat ? liveReducedFreedBytes() : tierReducedFreedBytes(activeTier, resident);
  const ceiling = Math.max(0, Math.min(effectiveCapBytes(), totalMemoryBytes - workingMargin()));
  return Math.max(0, Math.min(freed, ceiling - resident));
}

/** The live loaded chat peak is authoritative; use the tier's standard peak only before chat has been loaded. */
export function liveReducedFreedBytes(): number {
  const saving = reducedSavings();
  return saving.chat + saving.voice;
}
const isVoiceItem = (item: LoadedInternal): boolean => item.role === "voice" || item.id === "voice" || item.id.startsWith("tts");
/** What Reduced frees from chat and from voice, apart (the shrink ladder counts the rest of each when it pauses voice or turns chat off). */
function reducedSavings(): { chat: number; voice: number } {
  const chat = findResidentHost(loaded.values());
  if (!chat || chat.id.includes("reduced")) return { chat: 0, voice: 0 };
  const reducedChatPeak = 5_700_000_000;
  const ledgerChatSaving = Math.max(0, chat.peakBytes - reducedChatPeak);
  const voice = [...loaded.values()].find(isVoiceItem);
  const reducedVoicePeak = templateBehavior(activeTier).reducedVoicePeakBytes;
  const voiceSaving = voice && !voice.id.includes("reduced") ? Math.max(0, voice.peakBytes - reducedVoicePeak) : 0;
  return { chat: ledgerChatSaving, voice: voiceSaving };
}

export function neverFitCapacityBytes(request: GovernorRequest, reducedBytes = liveReducedFreedBytes()): number {
  const baseRoom = tierRoomBytes();
  const capBytes = request.tier ? tierCapBytes(request.tier, baseRoom) : baseRoom;
  const chat = findResidentHost(loaded.values());
  const isHouseholdMax = request.tier === "max" && request.caller !== "dev" && request.caller !== "test";
  // Reduced and the video context floor are the same chat memory saving. The
  // warm pool is already included in tierRoomBytes/canAdmit's reclaimable room.
  const windowShrinkBytes = isMemoryHungryRole(request.role) && chat ? Math.max(0, chat.peakBytes - 5_700_000_000) : 0;
  return capBytes + (isHouseholdMax ? Math.max(reducedBytes, windowShrinkBytes) : 0);
}
export function fitsEverForTier(request: GovernorRequest, opts: { reducedFreedBytes?: number } = {}): { fits: boolean; capBytes: number; peakBytes: number } {
  const peakBytes = peakFor(request).bytes;
  if (!request.tier) return { fits: fitsEver(request), capBytes: tierRoomBytes(), peakBytes };
  // A household Max job is sized from the Max room (TIER-ROOM-01); dev and test jobs never count on Reduced. An explicit figure (a bench, a test) replaces the ledger's.
  const householdMax = request.tier === "max" && request.caller !== "dev" && request.caller !== "test";
  const capBytes = opts.reducedFreedBytes !== undefined ? tierCapBytes(request.tier, tierRoomBytes(), opts.reducedFreedBytes) : tierCapBytes(request.tier, tierRoomBytes(householdMax ? "max" : "resident"));
  return { fits: peakBytes <= capBytes, capBytes, peakBytes };
}
export function neverFitTierReason(request: GovernorRequest, capBytes: number, peakBytes = peakFor(request).bytes): string {
  const tier = request.tier![0]!.toUpperCase() + request.tier!.slice(1);
  return `This ${tier} job needs about ${(peakBytes / GB).toFixed(0)} GB and ${tier} on this computer holds ${(capBytes / GB).toFixed(0)} GB. Use Standard, or ask an admin about Max.`;
}

export const NEVER_FITS_MESSAGE = "This is too big for this computer even with everything else paused.";
export function logNeverFit(request: GovernorRequest, capBytes: number, peakBytes = peakFor(request).bytes): void {
  logger.appendLine(JSON.stringify({ event: "governor.never_fit", id: request.id, caller: request.caller ?? "household", role: request.role ?? null, tier: request.tier ?? null, required_bytes: peakBytes, capacity_bytes: capBytes, reduced_freed_bytes: liveReducedFreedBytes(), warm_pool_bytes: [...loaded.values()].filter((item) => item.class === "warm" && !item.pinned).reduce((sum, item) => sum + item.peakBytes, 0), loaded: [...loaded.values()].map((item) => ({ id: item.id, peak_bytes: item.peakBytes, live_bytes: item.liveBytes, class: item.class })) }));
}

export function neverFitReason(request: GovernorRequest): string {
  const peak = peakFor(request).bytes;
  const reservedBytes = [...loaded.values()].filter((item) => item.class === "reserved").reduce((sum, item) => sum + item.peakBytes, 0);
  const afterChat = Math.max(0, Math.min(effectiveCapBytes() - reservedBytes, totalMemoryBytes - reservedBytes - workingMargin()));
  const role = request.role ?? request.id;
  const label = role === "image" ? "picture" : ROLES[role as keyof typeof ROLES]?.label.toLowerCase() ?? "request";
  const needs = (peak / GB).toFixed(1);
  const available = (afterChat / GB).toFixed(1);
  if (isMemoryHungryRole(role)) return `This video needs about ${needs} GB of memory and this computer has ${available} GB for pictures and videos after chat. Try a shorter clip, or ask an admin to turn video off for this computer.`;
  if (role === "image") return `This picture needs about ${needs} GB of memory and this computer has ${available} GB for pictures and videos after chat. Try a smaller picture, or ask an admin to choose a smaller picture model.`;
  return `This ${label} needs about ${needs} GB of memory and this computer has ${available} GB for jobs after chat. Try a smaller ${label} or ask an admin to turn it off for this computer.`;
}

export interface EvictionRoom {
  roomBytes: number;
  evictionOrder: string[];
  capBytes?: number;
  fitsCap?: boolean;
}

const classRank: Record<GovernorClass, number> = { reserved: 0, warm: 1, burst: 2 };
// Exact ids only (a renamed or new item never silently takes a rank): `vision`, the picture edit model and `coding`
// have their own place in the order; `image-pool`, the other warm workers and anything unknown rank 4, and burst job
// entries rank 0. `image-tools` and `look` are pinned and never candidates.
const exactEvictionRanks: Record<string, number> = { vision: 1, "edit-model": 2, coding: 3 };
/** The memory note's 4.3 order inside a class: finished burst workers first, then warm items from cheapest to dearest to reload. */
const evictionRank = (item: LoadedInternal): number => exactEvictionRanks[item.id] ?? (item.class === "burst" ? 0 : 4);

const byEvictionOrder = (a: LoadedInternal, b: LoadedInternal): number => classRank[b.class] - classRank[a.class] || evictionRank(a) - evictionRank(b) || new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime();

/** Room a request could use after eligible idle items are unloaded. */
export function roomAfterEviction(request: GovernorRequest, busy: (id: string) => boolean = () => false, now = Date.now()): EvictionRoom {
  const targetClass = requestClass(request);
  const candidates = [...loaded.values()].filter((item) => {
    if (item.class === "reserved" || item.pinned || item.evicting || item.kind === "generator" || busy(item.id)) return false;
    const warmGracePassed = item.class === "warm" && now - new Date(item.lastUsedAt).getTime() >= GovernorRules.warmEvictionGraceMs;
    if (classRank[item.class] < classRank[targetClass] && !warmGracePassed) return false;
    if (item.class === "warm" && !warmGracePassed) return false;
    return true;
  }).sort(byEvictionOrder);
  let roomBytes = admissionRoomBytes();
  const evictionOrder: string[] = [];
  for (const item of candidates) {
    evictionOrder.push(item.id);
    roomBytes += item.peakBytes;
  }
  return { roomBytes, evictionOrder };
}
export function roomAfterEvictionForTier(request: GovernorRequest, busy: (id: string) => boolean = () => false, now = Date.now()): EvictionRoom {
  const room = roomAfterEviction(request, busy, now);
  const fit = fitsEverForTier(request);
  return { ...room, capBytes: fit.capBytes, fitsCap: room.roomBytes >= fit.peakBytes && fit.peakBytes <= fit.capBytes };
}

export interface ReclaimItem { id: string; kind: GovernorClass; bytes: number }
/** MEM-SPACE-03: the idle items the Stack owns that an unload could free right now, in eviction order. Reserved items (chat), pinned items, items already leaving, generators and busy items are never listed; a warm item is listed only once idle past the 2 minute grace, and the bytes still inside it are reported apart. Ids and byte counts only. */
export function reclaimableItems(busy: (id: string) => boolean = () => false, now = Date.now()): { items: ReclaimItem[]; heldForGraceBytes: number } {
  let heldForGraceBytes = 0;
  const eligible = [...loaded.values()].filter((item) => {
    // Only what an unload can actually stop: jit roles and the picture worker, the same set the poll evicts.
    if (!(item.kind === "jit" || item.id === "image-pool")) return false;
    if (item.class === "reserved" || item.pinned || item.evicting || item.kind === "generator" || busy(item.id)) return false;
    if (item.class === "warm" && now - new Date(item.lastUsedAt).getTime() < GovernorRules.warmEvictionGraceMs) { heldForGraceBytes += item.peakBytes; return false; }
    return true;
  }).sort(byEvictionOrder);
  return { items: eligible.map((item) => ({ id: item.id, kind: item.class, bytes: item.peakBytes })), heldForGraceBytes };
}
/** Marks an item as leaving so the poll and admission leave it alone while a caller unloads it; false when it is gone or already leaving. */
export function beginEvicting(id: string): boolean { const item = loaded.get(id); if (!item || item.evicting) return false; item.evicting = true; return true; }
/** Clears the leaving mark after an unload that did not happen. */
export function cancelEvicting(id: string): void { const item = loaded.get(id); if (item) item.evicting = false; }
/** Unloads the image worker through its service; false when none is registered or it declined (busy). */
export function hasWarmWorkerUnload(id: string): boolean { return warmWorkerUnloads.has(id); }
export async function unloadWarmWorker(id: string): Promise<boolean> { const unload = warmWorkerUnloads.get(id); return unload ? Boolean(await unload()) : false; }

export function peakFor(request: GovernorRequest): { bytes: number; measured: boolean } {
  let base: number;
  let measured = false;
  if (request.measuredPeakBytes && request.measuredPeakBytes > 0) { base = request.measuredPeakBytes; measured = true; }
  else if (request.dryRunPeakBytes && request.dryRunPeakBytes > 0) base = request.dryRunPeakBytes;
  else if (!request.modelFileBytes) base = request.requestedBytes;
  else {
    const multiplier = GovernorRules.engineMultipliers[request.engine as keyof typeof GovernorRules.engineMultipliers] ?? GovernorRules.engineMultipliers.default;
    base = Math.ceil(request.modelFileBytes * multiplier);
  }
  return { bytes: base + (request.headroomBytes ?? 0), measured };
}

/** Replace a provisional admission peak with the process memory
 * measured after this exact process passed its post-load check; that
 * reading is also the runaway watch's baseline for this run. */
export function refreshMeasuredPeak(handle: GovernorHandle, processBytes: number): void {
  if (!Number.isFinite(processBytes) || processBytes <= 0) return;
  const item = loaded.get(handle.id);
  if (!item || (handle.token !== undefined && item.token !== handle.token)) return;
  const bytes = Math.ceil(processBytes);
  item.peakBytes = bytes;
  item.measured = true;
  item.peakBaselineBytes = bytes + item.headroomBytes;
  item.runPeakBytes = bytes;
  item.recordedPeakBytes = bytes;
  item.grewRaised = false;
}

/** Records the image worker's measured live pool peak under its stable
 * ledger id. The image job owns the handle, while the resident pool keeps
 * that same governor item after the handle is released. */
export function refreshMeasuredPeakById(id: string, processBytes: number): void {
  const item = loaded.get(id);
  if (!item || !Number.isFinite(processBytes) || processBytes <= 0) return;
  const bytes = Math.ceil(processBytes);
  item.peakBytes = bytes;
  item.measured = true;
  item.peakBaselineBytes = null;
  item.runPeakBytes = 0;
  item.recordedPeakBytes = bytes;
  item.grewRaised = false;
}

/** A managed worker exited, so its warm reservation is no longer resident. */
export function forgetLoadedItem(id: string): void {
  const item = loaded.get(id);
  if (!item) return;
  if (item.grewRaised) resolveHealth(`resident-memory-grew.${item.id}`);
  loaded.delete(id);
  freeMemoryBytes += item.peakBytes;
}

function loadedBytes(): number {
  return [...loaded.values()].reduce((sum, item) => sum + item.peakBytes, 0);
}

function workingMargin(): number {
  return workingMarginBytes(activeTier);
}

/** DEV-CHECKOUT-01: a job at or above this size is heavy whatever its role (a big picture, a long clip). */
export const HEAVY_JOB_BYTES = 16 * GB;
/** The one place a request gets its job class (essential, interactive or heavy). An explicit `jobClass` wins, then size, then the role. */
export function jobClassOf(request: GovernorRequest, peakBytes: number = request.measuredPeakBytes ?? request.requestedBytes): JobClass {
  if (request.jobClass) return request.jobClass;
  if (peakBytes >= HEAVY_JOB_BYTES) return "heavy";
  const role = (request.role ?? request.id) as keyof typeof ROLE_JOB_CLASS;
  if (ROLE_JOB_CLASS[role]) return ROLE_JOB_CLASS[role];
  const memory = requestClass(request);
  return memory === "reserved" ? "essential" : memory === "warm" ? "interactive" : "heavy";
}
function usesFlexBand(request: GovernorRequest, peakBytes: number): boolean {
  const freeAfterAdmission = freeMemoryBytes - peakBytes;
  return request.role === "image"
    && requestClass(request) === "warm"
    && pressure === "normal"
    && flexBandBorrowerToken === null
    && freeAfterAdmission < workingMargin()
    && workingMargin() - freeAfterAdmission <= GovernorRules.q8FlexBandBytes
    && freeAfterAdmission >= GovernorRules.q8FlexFloorBytes
    && loadedBytes() + peakBytes <= effectiveCapBytes();
}

/** The memory watchdog's say on a start, from the whole machine's real
 * numbers (lib/memoryWatchdog.ts). One hook, so every generative start
 * (picture, clip, image tools, voice engine) asks it the same way. */
export type AdmissionGate = (request: GovernorRequest, peakBytes: number) => { ok: true } | { ok: false; reason: string };
let admissionGate: AdmissionGate | null = null;
export function setAdmissionGate(gate: AdmissionGate | null): void { admissionGate = gate; }
/** Why a request is waiting, in the words the person sees: the same reasons the decision log gives, so an alert never says only "cannot admit". */
function waitReasonFor(request: GovernorRequest): string {
  const gatedNow = gateVerdict(request, peakFor(request).bytes);
  const ladderWait = ladderActive() ? getReclaimSteps(request.id).at(-1) : undefined;
  return windowHolds(request) ? "A Max job is waiting for the computer." : heldByCodingMode(request) ? "The large coding mode is holding this work." : ladderHolds(request) ? LADDER_HOLD_TEXT : ladderWait?.step === "ladder_wait" ? LADDER_WAIT_TEXT : ladderWait?.step === "ladder_shrink" ? LADDER_SHRINK_TEXT : !gatedNow.ok ? gatedNow.reason : pressure !== "normal" ? `Memory pressure is ${pressure}.` : "The current memory budget cannot admit the request.";
}
/** A request that has waited this long raises the memory-wait alert even if it was only ever refused once. */
const LONG_WAIT_ALERT_MS = 60_000;
export function gateVerdict(request: GovernorRequest, peakBytes: number): { ok: true } | { ok: false; reason: string } { return admissionGate ? admissionGate(request, peakBytes) : { ok: true }; }

/** Whether the Max window keeps this request out. While a Max job is open nothing but the owner and reserved items starts; while it only drains, a generator that is not Boost or Max may still start by fit (QUEUE-FIT-01), and the backfill guard stops that once the Max job has waited too long. */
function windowHolds(request: GovernorRequest): boolean {
  if (maxWindow.state === "none" || request.id === maxWindow.ownerId) return false;
  if (request.codingLevel) return true;
  // Chat and voice always pass; under a coding window so does the coding engine itself.
  if (requestClass(request) === "reserved" || (codingWindow() && (request.role ?? request.id) === "coding")) return false;
  if (maxWindow.state === "draining" && request.kind === "generator" && !isBoostOrMax(request.tier)) return false;
  return true;
}

/** The tier rules that outlive the single-generator rule: one Boost or Max loaded at a time, and a Max job runs alone among generators. */
function tierRulesHold(request: GovernorRequest, existing: LoadedInternal | undefined): boolean {
  const others = [...loaded.values()].filter((item) => item !== existing);
  if (isBoostOrMax(request.tier) && others.some((item) => isBoostOrMax(item.tier))) return false;
  if (request.tier === "max" && others.some((item) => item.kind === "generator")) return false;
  return true;
}

function canAdmit(request: GovernorRequest, peakBytes: number): boolean {
  if (windowHolds(request)) return false;
  if (ladderHolds(request)) return false;
  if (heldByCodingMode(request)) return false;
  if (memoryReadingDegraded) return false;
  // The Max owner is sized from the Max room, the same room the candidates and capabilities answers are built from (TIER-ROOM-01).
  const maxRoom = request.tier === "max" && request.caller !== "dev" && request.caller !== "test" && maxWindow.ownerId === request.id;
  if (request.tier && peakBytes > tierCapBytes(request.tier, tierRoomBytes(maxRoom ? "max" : "resident"))) return false;
  if (!gateVerdict(request, peakBytes).ok) return false;
  if (pressure === "critical" || (pressure === "warn" && requestClass(request) !== "reserved")) return false;
  const existing = loaded.get(request.id);
  if (!tierRulesHold(request, existing)) return false;
  const cap = effectiveCapBytes();
  const growth = Math.max(0, peakBytes - (existing?.peakBytes ?? 0));
  // Chat and voice come before the coding hold: its bytes are not counted against them (the free memory check below still is).
  const yielded = requestClass(request) === "reserved" ? [...loaded.values()].filter((item) => isCodingHoldId(item.id)).reduce((sum, item) => sum + item.peakBytes, 0) : 0;
  if (loadedBytes() - yielded + overageBytes() + growth > cap) return false;
  return freeMemoryBytes - growth >= workingMargin() || usesFlexBand(request, growth);
}

/** Read-only admission preview for configuration and budget views. Uses the exact same
 * governor predicates as a real admission, without queuing or mutating refusal state. */
export function wouldAdmitNow(request: GovernorRequest): { fits: boolean; message: string } {
  request = taggedRequest(request);
  if (runState !== "running") return { fits: false, message: "The Stack is paused." };
  const switchedOff = roleDisabledReason(request.role ?? request.id);
  if (switchedOff) return { fits: false, message: switchedOff };
  const peak = peakFor(request).bytes;
  if (memoryReadingDegraded) return { fits: false, message: "The memory reading is unavailable." };
  if (!fitsEverForTier(request).fits) return { fits: false, message: neverFitReason(request) };
  if (!canAdmit(request, peak)) {
    const free = Math.max(0, freeMemoryBytes - workingMargin());
    return { fits: false, message: `The current memory budget can admit about ${formatGb(free)} GB more; this needs ${formatGb(peak)} GB.` };
  }
  return { fits: true, message: "Fits the current memory budget." };
}

function formatGb(bytes: number): string { return (bytes / GB).toFixed(1); }

/** Whether the request would be admitted if `freedBytes` of loaded jit memory were gone. The memory watchdog's gate is not asked: it reads real memory, which the item to be evicted still holds. */
function wouldAdmitAfterFreeing(request: GovernorRequest, peakBytes: number, freedBytes: number): boolean {
  if (memoryReadingDegraded || pressure !== "normal") return false;
  if (!tierRulesHold(request, loaded.get(request.id))) return false;
  return loadedBytes() + overageBytes() - freedBytes + peakBytes <= effectiveCapBytes() && freeMemoryBytes + freedBytes - peakBytes >= workingMargin();
}

// ---- SHRINK-LADDER-01: a waiting job shrinks other roles (owner directive 2026-12-05) ----
// A generator job that cannot fit now is let in by freeing other roles, in this order: (1) warm idle models go first (coding,
// vision, the picture pool: the yield and eviction paths in the poll); (2) chat and voice go to Reduced, then judge, voice,
// speech and embed are paused one at a time; (3) only if it still cannot fit, chat is turned off. One step per poll, only the
// steps the job needs, never a role serving a request, and chat or voice only once the person's turn is over (the quiet window
// the video shrink uses). When the job ends (and no other waiting job needs the room) every step is undone in reverse order and
// each role is checked back. The setting `stack.memory.shrink_for_waiting_jobs` (default on) turns it off: the old rules hold exactly.

/** One step of the ladder. `reduced` swaps chat (and voice) to the Reduced models; `pause` stops one role's process; `chat_off` stops chat. */
export type LadderStep = { kind: "reduced" } | { kind: "pause"; role: string } | { kind: "chat_off" };
/** The roles paused after Reduced, in this order. Chat comes last of all, as its own step. */
export const LADDER_PAUSE_ROLES = ["judge", "tts", "stt", "embed"] as const;
/** `done`: this call shrank it. `already`: it was already small or off (someone else's doing; the ladder does not undo it). `busy`: a request is running, asked again on a later poll. `failed`: it cannot be done; the ladder skips it for this job. */
export type LadderShrinkResult = "done" | "already" | "busy" | "failed";
/** `done` only after the role answered its post-load check. */
export type LadderRestoreResult = "done" | "busy" | "failed";
export interface ShrinkLadderActions {
  shrink(step: LadderStep): Promise<LadderShrinkResult>;
  restore(step: LadderStep): Promise<LadderRestoreResult>;
  /** True while the role serves a request: it is never shrunk then. */
  busy(role: string): boolean;
  /** Epoch milliseconds of the latest chat, speech or voice request. */
  lastInteractiveAt(): number | null;
}
/** A restore that keeps failing is given up after this many tries, with a health item that names the role. */
export const LADDER_RESTORE_ATTEMPTS = 5;
export const LADDER_HOLD_TEXT = "This waits for a bigger job that needs the memory now. It starts when that job has room or ends.";
export const LADDER_WAIT_TEXT = "Waiting for a chat or voice request to finish before making room for this job.";
export const LADDER_SHRINK_TEXT = "Making room for this job by shrinking other features. They come back when it ends.";
let ladderEnabled = true;
let ladderActions: ShrinkLadderActions | null = null;
/** Wired once at start (daemon.ts). With no actions the ladder is off whatever the setting says, so nothing counts on room it cannot make. */
export function setShrinkLadderActions(actions: ShrinkLadderActions | null): void { ladderActions = actions; }
function ladderActive(): boolean { return ladderEnabled && ladderActions !== null; }
type TakenStep = { step: LadderStep; role: string; owned: boolean; attempts: number };
let ladder: { ownerId: string | null; served: Set<string>; taken: TakenStep[]; failed: Set<string>; workersAsked: Set<string>; waitSince: { id: string; at: number } | null } = { ownerId: null, served: new Set(), taken: [], failed: new Set(), workersAsked: new Set(), waitSince: null };
let ladderBusy = false;
const stepKey = (step: LadderStep): string => step.kind === "pause" ? `pause:${step.role}` : step.kind;
/** What the ladder holds now, for status views and tests. */
export function getShrinkLadder(): { enabled: boolean; active: boolean; ownerId: string | null; taken: Array<{ step: string; role: string; owned: boolean }> } {
  return { enabled: ladderEnabled, active: ladderActive(), ownerId: ladder.ownerId, taken: ladder.taken.map((taken) => ({ step: stepKey(taken.step), role: taken.role, owned: taken.owned })) };
}
function ledgerItemsOfRole(role: string): LoadedInternal[] {
  return [...loaded.values()].filter((item) => item.kind !== "generator" && (item.id === role || item.role === role || (role === "tts" && isVoiceItem(item))));
}
function isLadderItem(item: LoadedInternal): boolean {
  const host = residentHostRole();
  return item.kind !== "generator" && ((host !== null && (item.id === host || item.role === host)) || LADDER_PAUSE_ROLES.some((role) => ledgerItemsOfRole(role).includes(item)));
}
function reservedBytesNow(): number { return [...loaded.values()].filter((item) => item.class === "reserved").reduce((sum, item) => sum + item.peakBytes, 0); }
interface PlannedStep { step: LadderStep; role: string; bytes: number }
/** The steps still open, in ladder order, each with what it frees on the live ledger. */
function ladderSteps(): PlannedStep[] {
  const host = residentHostRole() ?? PRIMARY_ROLE;
  const closed = new Set([...ladder.taken.map((taken) => stepKey(taken.step)), ...ladder.failed]);
  const steps: PlannedStep[] = [];
  const saving = reducedSavings();
  const reducedPlanned = !closed.has("reduced") && saving.chat + saving.voice > 0;
  if (reducedPlanned) steps.push({ step: { kind: "reduced" }, role: host, bytes: saving.chat + saving.voice });
  for (const role of LADDER_PAUSE_ROLES) {
    const step: LadderStep = { kind: "pause", role };
    if (closed.has(stepKey(step))) continue;
    const items = ledgerItemsOfRole(role).filter((item) => !item.pinned && !item.evicting);
    const bytes = items.reduce((sum, item) => sum + item.peakBytes + overageOf(item.id), 0) - (role === "tts" && reducedPlanned ? saving.voice : 0);
    if (items.length > 0 && bytes > 0) steps.push({ step, role, bytes });
  }
  const chat = findResidentHost(loaded.values());
  if (chat && !chat.pinned && !closed.has("chat_off")) {
    const bytes = chat.peakBytes + overageOf(chat.id) - (reducedPlanned ? saving.chat : 0);
    if (bytes > 0) steps.push({ step: { kind: "chat_off" }, role: host, bytes });
  }
  return steps;
}
/** Bytes the warm models (and finished workers) still hold that step 1 gives back on its own: idle, inside their grace, or serving a request they will finish first. Pinned items and running generators are not counted. */
function warmPendingBytes(exceptId: string): number {
  return [...loaded.values()].filter((item) => item.id !== exceptId && item.class !== "reserved" && !item.pinned && item.kind !== "generator" && (item.kind === "jit" || item.id === "image-pool")).reduce((sum, item) => sum + item.peakBytes + overageOf(item.id), 0);
}
/** Whether the job would pass canAdmit's memory and level tests with `freedBytes` gone, `reservedFreedBytes` of it from reserved roles. The memory watchdog's gate is not asked (it reads real memory, which the roles to be freed still hold). */
function fitsAfterFreeing(request: GovernorRequest, peakBytes: number, freedBytes: number, reservedFreedBytes: number, reducedClosed: boolean): boolean {
  const existing = loaded.get(request.id);
  const growth = Math.max(0, peakBytes - (existing?.peakBytes ?? 0));
  if (loadedBytes() + overageBytes() - freedBytes + growth > effectiveCapBytes()) return false;
  if (freeMemoryBytes + freedBytes - growth < workingMargin()) return false;
  if (!request.tier) return true;
  const reserved = Math.max(0, reservedBytesNow() - reservedFreedBytes);
  const resident = Math.max(0, Math.min(effectiveCapBytes() - reserved, totalMemoryBytes - reserved - workingMargin()));
  const maxOwner = request.tier === "max" && request.caller !== "dev" && request.caller !== "test" && maxWindow.ownerId === request.id;
  return peakBytes <= tierCapBytes(request.tier, maxOwner && !reducedClosed ? resident + reducedRoomBytes() : resident);
}
/** Whether the whole ladder (step 1 included) would let the job in on the live ledger. */
function ladderCanFit(request: GovernorRequest): boolean {
  const steps = ladderSteps();
  const stepBytes = steps.reduce((sum, step) => sum + step.bytes, 0);
  return fitsAfterFreeing(request, peakFor(request).bytes, warmPendingBytes(request.id) + stepBytes, stepBytes, true);
}
/** SHRINK-LADDER-01: the most a job could get with every warm model gone and every ladder role shrunk or off. Only pinned items and the reserved roles outside the ladder (wake word, router, rerank) stay. A level's own cap still applies (Standard and Boost are shares of the room left for jobs). */
export function ladderCapacityBytes(request: GovernorRequest): number {
  const kept = [...loaded.values()].filter((item) => item.id !== request.id && item.kind !== "generator" && (item.pinned || (item.class === "reserved" && !isLadderItem(item))));
  const keptBytes = kept.reduce((sum, item) => sum + item.peakBytes, 0);
  const keptReserved = kept.filter((item) => item.class === "reserved").reduce((sum, item) => sum + item.peakBytes, 0);
  const room = Math.max(0, Math.min(effectiveCapBytes() - keptBytes, totalMemoryBytes - keptBytes - workingMargin()));
  if (!request.tier) return room;
  const resident = Math.max(0, Math.min(effectiveCapBytes() - keptReserved, totalMemoryBytes - keptReserved - workingMargin()));
  return Math.min(room, tierCapBytes(request.tier, resident));
}
/** True once no job the ladder shrank for is waiting or running. */
function ladderOwnerDone(): boolean {
  for (const id of ladder.served) {
    if (queue.some((entry) => !entry.settled && entry.request.id === id)) return false;
    if (loaded.get(id)?.kind === "generator") return false;
  }
  return true;
}
/** SHRINK-LADDER-01: what waits for the job: a role the ladder paused or turned off stays off while the job waits or runs, and a coding model that yields to generators is not loaded back ahead of a waiting job the ladder can make fit (the 2026-12-05 Boost wait: the coding model went for the job and the next coding request loaded it again within a second, 25 minutes running). */
function ladderHolds(request: GovernorRequest): boolean {
  if (!ladderActive()) return false;
  if (ladder.served.size > 0 && !ladderOwnerDone()) {
    const role = request.role ?? request.id;
    if (ladder.taken.some((taken) => taken.owned && taken.step.kind !== "reduced" && taken.role === role)) return true;
  }
  if (request.kind === "jit" && request.yieldsToGenerators) {
    return queue.some((entry) => !entry.settled && mayMakeRoom(entry.request) && entry.request.id !== request.id && !windowHolds(entry.request) && !heldByCodingMode(entry.request) && ladderCanFit(entry.request));
  }
  return false;
}
/** A coding hold takes what is spare: nothing is shrunk, unloaded or restarted to make room for it. */
const mayMakeRoom = (request: GovernorRequest): boolean => request.kind === "generator" && !request.codingLevel;
/** The first waiting entry the ladder works for: the Max owner while the window drains, otherwise the first entry not held back by the ladder itself. */
function ladderHead(): QueuedEntry | undefined {
  const maxOwner = maxWindow.state === "draining" ? queue.find((entry) => !entry.settled && entry.request.id === maxWindow.ownerId) : undefined;
  return maxOwner ?? queue.find((entry) => !entry.settled && !entry.request.codingLevel && !ladderHolds(entry.request));
}
const LADDER_STEP_TEXT: Record<LadderStep["kind"], (role: string) => string> = {
  reduced: () => "A job was waiting for memory, so chat and voice moved to their smaller Reduced models for the length of the job.",
  pause: (role) => `A job was waiting for memory, so ${ROLES[role as keyof typeof ROLES]?.label ?? role} was paused for the length of the job.`,
  chat_off: () => "A job needed more memory than anything else could give, so chat was turned off for the length of the job. It comes back when the job ends.",
};

/** One look at the ladder per poll: undo it when its jobs are done, otherwise take the next step the waiting job needs. */
function ladderTick(now: number, unloadItem: (id: string) => Promise<boolean | void> | boolean | void): void {
  const actions = ladderActions;
  if (!actions || ladderBusy || chatYieldBusy || memoryReadingDegraded) return;
  // Turned off mid-job: nothing new is shrunk, but what was shrunk still comes back when its jobs are done.
  if (!ladderEnabled && ladder.taken.length === 0) return;
  if (ladder.taken.length === 0 && ladder.served.size > 0 && ladderOwnerDone()) clearLadder();
  if (ladder.taken.length > 0 && ladderOwnerDone()) {
    // Another waiting job the shrunk ledger can fit takes the ladder over, so chat is not put back only to be shrunk again.
    const next = queue.find((entry) => !entry.settled && mayMakeRoom(entry.request) && !windowHolds(entry.request) && !heldByCodingMode(entry.request) && ladderCanFit(entry.request));
    if (next) { ladder.ownerId = next.request.id; ladder.served.add(next.request.id); return; }
    // The job's warm worker (kept for a next job that is not coming) goes first, so the roles have their memory back.
    for (const id of ladder.served) {
      const item = loaded.get(id);
      if (!item || item.kind !== "jit" || item.evicting || ladder.workersAsked.has(id)) continue;
      ladder.workersAsked.add(id);
      item.evicting = true;
      const token = item.token;
      void (async () => {
        let unloaded: boolean | void = undefined;
        try { unloaded = await unloadItem(id); } catch { unloaded = false; }
        if (unloaded === false) { item.evicting = false; return; }
        decide("Unloaded", "The job that made room is done, so its worker went to give the memory back.", id);
        if (loaded.get(id) === item && item.token === token) { loaded.delete(id); freeMemoryBytes += item.peakBytes; }
      })();
    }
    // Asked once: one that declined (busy, or no worker to stop) does not keep the roles from coming back.
    if ([...ladder.served].some((id) => loaded.get(id)?.evicting)) return;
    const last = ladder.taken.at(-1)!;
    if (!last.owned) { ladder.taken.pop(); if (ladder.taken.length === 0) clearLadder(); return; }
    ladderBusy = true;
    void actions.restore(last.step).then((result) => {
      if (result === "done") {
        ladder.taken.pop();
        decide("Restored", last.step.kind === "reduced" ? "The job is done, so chat and voice are back on their usual models." : `The job is done, so ${ROLES[last.role as keyof typeof ROLES]?.label ?? last.role} is back and answered its check.`, last.role);
        if (last.step.kind === "chat_off") resolveHealth("shrink-ladder-chat-off");
      } else if (result === "failed") {
        last.attempts++;
        if (last.attempts >= LADDER_RESTORE_ATTEMPTS) {
          ladder.taken.pop();
          const label = ROLES[last.role as keyof typeof ROLES]?.label ?? last.role;
          decide("Not restored", `${label} did not come back after the job.`, last.role);
          raise({ code: `shrink-ladder-restore-failed.${last.role}`, severity: "warning", title: `${label} did not come back after a big job`, text: `The Stack paused ${label} so a job fit, and could not start it again after the job ended. It starts again with the next request.`, cause: `${LADDER_RESTORE_ATTEMPTS} tries to start ${label} again failed its check.`, fix: { label: "Restart engine", action: "restart_engine" } });
          if (last.step.kind === "chat_off") resolveHealth("shrink-ladder-chat-off");
        }
      }
      if (ladder.taken.length === 0) clearLadder();
    }).catch(() => { last.attempts++; }).finally(() => { ladderBusy = false; });
    return;
  }
  if (!ladderEnabled) return;
  const head = ladderHead();
  if (!head || !mayMakeRoom(head.request) || windowHolds(head.request) || heldByCodingMode(head.request) || pressure !== "normal") return;
  const peak = peakFor(head.request).bytes;
  if (canAdmit(head.request, peak)) return;
  // A job already running finishes first: its memory comes back on its own, and a Max job runs alone (tierRulesHold).
  if ([...loaded.values()].some((item) => item.kind === "generator" && item.id !== head.request.id)) return;
  if (!tierRulesHold(head.request, loaded.get(head.request.id))) return;
  // Step 1 first: when the warm models alone make room (the yield and eviction paths unload them; a busy one finishes its request first), nothing else is shrunk.
  const warm = warmPendingBytes(head.request.id);
  if (fitsAfterFreeing(head.request, peak, warm, 0, false)) return;
  const steps = ladderSteps();
  const total = steps.reduce((sum, step) => sum + step.bytes, 0);
  // The ladder cannot make it fit: nothing is shrunk for nothing (the never-fit check or the Max drain decides).
  if (steps.length === 0 || !fitsAfterFreeing(head.request, peak, warm + total, total, true)) return;
  const next = steps[0]!;
  if (ladder.waitSince?.id !== head.request.id) ladder.waitSince = { id: head.request.id, at: now };
  const quietSeconds = head.request.quietSeconds ?? 60;
  const maxWaitSeconds = head.request.quietMaxWaitSeconds === null ? Number.POSITIVE_INFINITY : head.request.quietMaxWaitSeconds ?? 600;
  const interactiveAt = actions.lastInteractiveAt();
  const quiet = interactiveAt === null || now - interactiveAt >= quietSeconds * 1000;
  const waitedOut = now - ladder.waitSince.at >= maxWaitSeconds * 1000;
  // Never a role serving a request (its work is never cut off), and the person's chat or voice turn finishes first.
  const busyRoles = next.step.kind === "reduced" ? [next.role, "tts"] : [next.role];
  if (busyRoles.some((role) => actions.busy(role)) || (!quiet && !waitedOut)) { reclaim(head.request.id, "ladder_wait", next.role, 0, now); return; }
  ladder.ownerId = head.request.id;
  ladder.served.add(head.request.id);
  ladderBusy = true;
  const waiting = head.request.id;
  void actions.shrink(next.step).then((result) => {
    if (result === "done" || result === "already") {
      ladder.taken.push({ step: next.step, role: next.role, owned: result === "done", attempts: 0 });
      if (result === "done") {
        decide(next.step.kind === "reduced" ? "Reduced" : next.step.kind === "chat_off" ? "Turned off" : "Paused", LADDER_STEP_TEXT[next.step.kind](next.role), next.role);
        reclaim(waiting, "ladder_shrink", next.role, next.bytes, now);
        if (next.step.kind === "chat_off") raise({ code: "shrink-ladder-chat-off", severity: "info", title: "Chat is off while a big job runs", text: "A job needed more memory than anything else could give, so chat was turned off. It comes back by itself when the job ends.", cause: `${waiting} needed about ${formatGb(peak)} GB.` });
      }
    } else if (result === "failed") {
      ladder.failed.add(stepKey(next.step));
      decide("Kept", `${ROLES[next.role as keyof typeof ROLES]?.label ?? next.role} could not be shrunk for a waiting job, so the next step is tried.`, next.role);
    }
    else if (result === "busy") reclaim(waiting, "ladder_wait", next.role, 0, now); // a request started meanwhile: asked again on a later poll
  }).catch(() => { ladder.failed.add(stepKey(next.step)); }).finally(() => { ladderBusy = false; });
}
function clearLadder(): void { ladder = { ownerId: null, served: new Set(), taken: [], failed: new Set(), workersAsked: new Set(), waitSince: null }; }

/** QUEUE-FIT-01: only a generator that is not reserved passes a waiting job; chat, voice and the warm models keep their own rules. */
function canBackfill(request: GovernorRequest): boolean { return request.kind === "generator" && requestClass(request) !== "reserved"; }
/** A waiting job closes the way once smaller jobs have been admitted past it and it has waited `backfillMaxWaitMs`: it is never starved. */
function agedOut(entry: QueuedEntry, now = Date.now()): boolean { return entry.passedOver && now - entry.queuedAt >= tuning.backfillMaxWaitMs; }
const BACKFILL_TEXT = "A smaller job fit beside the work running, so it went ahead of one that is still waiting.";
const BACKFILL_CLOSED_TEXT = "A bigger job has waited long enough, so nothing starts ahead of it now. This starts after it.";
/** The queued jobs a new or waiting job would pass: those that cannot be admitted themselves right now. */
function waitingAhead(request: GovernorRequest): QueuedEntry[] { return queue.filter((entry) => !entry.settled && entry.request.id !== request.id && !canAdmit(entry.request, peakFor(entry.request).bytes) && !ladderHolds(entry.request)); }

/** One look at the queue in order, used after a release and on every poll. A job that fits is admitted even when a bigger one before it still waits; once a waiting job has been passed for `backfillMaxWaitMs`, nothing more goes past it. */
function admitFromQueue(): void {
  const blocked: QueuedEntry[] = [];
  let index = 0;
  while (index < queue.length) {
    const entry = queue[index]!;
    if (entry.settled) { queue.splice(index, 1); continue; }
    // An entry the shrink ladder holds back (a paused role, a yielding coding model) waits for the job; it is not a job others pass.
    if (!canAdmit(entry.request, peakFor(entry.request).bytes)) { if (!ladderHolds(entry.request)) blocked.push(entry); index++; continue; }
    const passing = blocked.length > 0 && canBackfill(entry.request);
    if (passing && blocked.some((waiting) => agedOut(waiting))) {
      if (!entry.closedLogged) { entry.closedLogged = true; decide("Held", BACKFILL_CLOSED_TEXT, entry.request.id, "backfill_closed", entry.request.caller); }
      blocked.push(entry); index++; continue;
    }
    settleAdmission(entry);
    queue.splice(index, 1);
    if (passing) { for (const waiting of blocked) waiting.passedOver = true; decide("Admitted", BACKFILL_TEXT, entry.request.id, "backfill", entry.request.caller); }
  }
}

export async function admit(request: GovernorRequest): Promise<GovernorHandle | { queued: true; position: number; class: GovernorClass; admitted: Promise<GovernorHandle | { refused: true; reason: string }> } | { refused: true; reason: string }> {
  request = taggedRequest(request);
  if (runState !== "running") { decide("Refused", "The Stack is paused.", request.id, undefined, request.caller); return { refused: true, reason: "The Stack is paused." }; }
  const switchedOff = roleDisabledReason(request.role ?? request.id);
  if (switchedOff) { decide("Refused", switchedOff, request.id, undefined, request.caller); return { refused: true, reason: switchedOff }; }
  if (request.poolPeakBytes && request.poolPeakBytes > request.requestedBytes) {
    const pooledRequest: GovernorRequest = { ...request, requestedBytes: request.poolPeakBytes, measuredPeakBytes: null, dryRunPeakBytes: null, modelFileBytes: null, poolPeakBytes: undefined };
    const pooledPeak = peakFor(pooledRequest).bytes;
    if (fitsEver(pooledRequest) && canAdmit(pooledRequest, pooledPeak)) request = pooledRequest;
    else request = { ...request, poolPeakBytes: undefined };
  }
  const peak = peakFor(request);
  const reducedBytes = request.caller === "dev" || request.caller === "test" ? 0 : liveReducedFreedBytes();
  const tierFit = fitsEverForTier(request, { reducedFreedBytes: reducedBytes });
  // SHRINK-LADDER-01: with the ladder on, a job is refused only when it would not fit even with every other role shrunk, paused or off.
  const maxCapacity = ladderActive() && request.kind === "generator" ? Math.max(neverFitCapacityBytes(request, reducedBytes), ladderCapacityBytes(request)) : neverFitCapacityBytes(request, reducedBytes);
  if (tierFit.peakBytes > maxCapacity) {
    logNeverFit(request, maxCapacity, tierFit.peakBytes);
    const reason = request.tier ? NEVER_FITS_MESSAGE : neverFitReason(request);
    decide("Refused", reason, request.id, undefined, request.caller);
    return { refused: true, reason };
  }
  if (memoryReadingDegraded) {
    decide("Refused", "The memory reading is unavailable.", request.id, undefined, request.caller);
    return { refused: true, reason: "The memory reading is unavailable." };
  }
  const passed = canBackfill(request) && !loaded.has(request.id) ? waitingAhead(request) : [];
  const fits = canAdmit(request, peak.bytes);
  const closedByBackfill = fits && passed.some((waiting) => agedOut(waiting));
  if (closedByBackfill || !fits) {
    for (let index = queue.length - 1; index >= 0; index--) if (queue[index]!.settled) queue.splice(index, 1);
    // One refusal per request that starts waiting: the queue's own retries of a request already waiting are not new refusals (they tripped the alert within seconds).
    const alreadyWaiting = queue.some((row) => !row.settled && row.request.id === request.id);
    const refusals = (refusalCounts.get(request.id) ?? 0) + (alreadyWaiting ? 0 : 1);
    refusalCounts.set(request.id, refusals);
    if (refusals >= 3) raise({ code: "admission-refused-repeatedly", severity: "warning", title: "Work is waiting for memory", text: `The governor has deferred ${request.id} repeatedly. ${waitReasonFor(request)}`, cause: waitReasonFor(request), fix: { label: "Free memory", action: "free_memory" } });
    const requestIsReserved = requestClass(request) === "reserved";
    const waitingNonReserved = queue.filter((entry) => !entry.settled && requestClass(entry.request) !== "reserved").length;
    const waitingReserved = queue.filter((entry) => !entry.settled && requestClass(entry.request) === "reserved").length;
    if ((!requestIsReserved && waitingNonReserved >= tuning.queueMax) || (requestIsReserved && waitingReserved >= tuning.queueMax * 4)) { decide("Refused", "The governor queue is full.", request.id, undefined, request.caller); return { refused: true, reason: "The governor queue is full." }; }
    const existing = queue.findIndex((entry) => entry.request.id === request.id);
    if (existing >= 0) return { queued: true, position: existing + 1, class: requestClass(request), admitted: queue[existing]!.admitted };
    let resolveQueued!: (result: GovernorHandle | { refused: true; reason: string }) => void;
    const admitted: Promise<GovernorHandle | { refused: true; reason: string }> = new Promise<GovernorHandle | { refused: true; reason: string }>((resolve) => { resolveQueued = resolve; });
    const entry: QueuedEntry = { request, settled: false, headSince: null, queuedAt: Date.now(), passedOver: false, closedLogged: closedByBackfill, admitted, resolve: resolveQueued };
    if (request.tier === "max" && request.caller !== "dev" && request.caller !== "test" && maxWindow.state === "none") {
      maxWindow = { state: "draining", ownerId: request.id, since: Date.now() };
      reclaim(request.id, "window_drain", "", 0);
      notifyMaxWindow("draining", request.id, request);
    }
    const callerRank = (caller: AdmissionCaller | undefined) => caller === "household" || caller === undefined ? 0 : 1;
    // ADMIN-04: inside a class (and a caller rank) the person's role priority decides the order, lower first; equal priority keeps arrival order.
    const ahead = (row: QueuedEntry) => rolePriorityOf(row.request.role ?? row.request.id) > rolePriorityOf(request.role ?? request.id);
    const insertAt = requestIsReserved ? queue.findIndex((row) => !row.settled && (requestClass(row.request) !== "reserved" || ahead(row))) : queue.findIndex((row) => !row.settled && (callerRank(row.request.caller) > callerRank(request.caller) || (callerRank(row.request.caller) === callerRank(request.caller) && ahead(row))));
    if (insertAt < 0) queue.push(entry); else queue.splice(insertAt, 0, entry);
    const unsettled = queue.filter((row) => !row.settled);
    if (unsettled.length > 0) {
      if (unsettled[0] === entry || unsettled[0]!.headSince === null) unsettled[0]!.headSince = Date.now();
      for (const row of unsettled.slice(1)) row.headSince = null;
    }
    for (let index = queue.length - 1; index >= 0; index--) if (queue[index]!.settled) queue.splice(index, 1);
    const gated = gateVerdict(request, peak.bytes);
    const heldByMode = heldByCodingMode(request);
    const heldByWindow = windowHolds(request);
    const closed = closedByBackfill && !heldByWindow && !heldByMode;
    decide("Queued", heldByWindow ? "A Max job is waiting for the computer. This one starts after it." : heldByMode ? "The large coding mode is holding Boost and Max picture, video and music work." : closed ? BACKFILL_CLOSED_TEXT : !gated.ok ? gated.reason : pressure !== "normal" ? `Memory pressure is ${pressure}.` : "The current memory budget cannot admit the request.", request.id, heldByWindow ? "max_window" : heldByMode ? "coding_mode" : closed ? "backfill_closed" : undefined, request.caller);
    return { queued: true, position: queue.indexOf(entry) + 1, class: requestClass(request), admitted };
  }
  refusalCounts.delete(request.id);
  resolveHealth("admission-refused-repeatedly");
  if (passed.length > 0) for (const waiting of passed) waiting.passedOver = true;
  const borrowsFlexBand = usesFlexBand(request, peak.bytes);
  const existing = loaded.get(request.id);
  if (existing) {
    existing.kind = request.kind;
    existing.class = requestClass(request);
    existing.tier = request.tier;
    existing.peakBytes = peak.bytes;
    existing.measured = peak.measured;
    existing.lastUsedAt = nowIso();
    existing.evicting = false;
    existing.token = nextToken++;
    existing.keepAliveSeconds = 0;
    existing.yieldsToGenerators = false;
    const handle: GovernorHandle = { id: request.id, kind: request.kind, class: requestClass(request), requestedBytes: peak.bytes, token: existing.token, retainWarm: request.retainWarm, ...(request.tier ? { tier: request.tier } : {}) };
    decide("Admitted", "The current memory budget has room.", request.id, undefined, request.caller);
    if (opensMaxWindow(request)) openMaxWindow(request);
    if (borrowsFlexBand) flexBandBorrowerToken = existing.token;
    return handle;
  }
  const item = loadedItemFor(request);
  loaded.set(request.id, item);
  if (borrowsFlexBand) flexBandBorrowerToken = item.token;
  decide("Admitted", "The current memory budget has room.", request.id, undefined, request.caller);
  if (passed.length > 0) decide("Admitted", BACKFILL_TEXT, request.id, "backfill", request.caller);
  if (opensMaxWindow(request)) openMaxWindow(request);
  return { id: request.id, kind: request.kind, class: requestClass(request), requestedBytes: peak.bytes, token: item.token, retainWarm: request.retainWarm, ...(request.tier ? { tier: request.tier } : {}) };
}

/** A request on a loaded item: its idle clock starts again. */
export function touch(id: string): void {
  const item = loaded.get(id);
  if (item) item.lastUsedAt = nowIso();
}

/** A spawned process's pid is known only after admission; the resident
 * RSS watch needs it on the loaded item. */
export function setGovernorPid(id: string, pid: number | null): void {
  const item = loaded.get(id);
  if (item) item.pid = pid;
}

export function getRunState(): RunState { return runState; }

export function setRunState(next: RunState): void {
  runState = next;
}

export async function pauseAll(): Promise<void> {
  if (runState === "paused") return;
  setRunState("pausing");
  closeMaxWindow();
  queue.length = 0;
  clearLadder();
  for (const item of [...loaded.values()]) {
    if (item.grewRaised) resolveHealth(`resident-memory-grew.${item.id}`);
    loaded.delete(item.id);
  }
  setRunState("paused");
}

export function resumeAll(): void { setRunState("running"); }

function settleAdmission(entry: QueuedEntry): void {
  if (opensMaxWindow(entry.request)) openMaxWindow(entry.request);
  const borrowsFlexBand = usesFlexBand(entry.request, peakFor(entry.request).bytes);
  const existing = loaded.get(entry.request.id);
  if (existing) {
    existing.kind = entry.request.kind;
    existing.class = requestClass(entry.request);
    existing.tier = entry.request.tier;
    existing.peakBytes = peakFor(entry.request).bytes;
    existing.measured = peakFor(entry.request).measured;
    existing.lastUsedAt = nowIso();
    existing.evicting = false;
    existing.token = nextToken++;
    const handle: GovernorHandle = { id: entry.request.id, kind: entry.request.kind, class: requestClass(entry.request), requestedBytes: existing.peakBytes, token: existing.token, retainWarm: entry.request.retainWarm, ...(entry.request.tier ? { tier: entry.request.tier } : {}) };
    decide("Admitted", "The current memory budget has room.", entry.request.id, undefined, entry.request.caller);
    if (borrowsFlexBand) flexBandBorrowerToken = existing.token;
    entry.settled = true;
    entry.resolve(handle);
    return;
  }
  const item = loadedItemFor(entry.request);
  loaded.set(entry.request.id, item);
  if (borrowsFlexBand) flexBandBorrowerToken = item.token;
  decide("Admitted", "The current memory budget has room.", entry.request.id, undefined, entry.request.caller);
  entry.settled = true;
  entry.resolve({ id: entry.request.id, kind: entry.request.kind, class: requestClass(entry.request), requestedBytes: item.peakBytes, token: item.token, retainWarm: entry.request.retainWarm, ...(entry.request.tier ? { tier: entry.request.tier } : {}) });
}

export function release(handle: GovernorHandle): void {
  const item = loaded.get(handle.id);
  // An older admission's handle frees nothing, so it admits nothing.
  if (!item || (handle.token !== undefined && item.token !== handle.token)) return;
  reclaimSteps.delete(handle.id);
  if (maxWindow.ownerId === handle.id) closeMaxWindow();
  if (handle.retainWarm) {
    delete item.tier;
    item.kind = "jit";
    item.class = "warm";
    item.idleTtlSeconds = idleTtlOverrides.get(item.id) ?? tuning.idleTtlSeconds;
    item.lastUsedAt = nowIso();
    item.pid = null;
    item.peakBaselineBytes = null;
    item.runPeakBytes = 0;
    item.recordedPeakBytes = 0;
    item.processBreaches = 0;
    item.grewRaised = false;
    item.keepAliveSeconds = 0;
    return;
  }
  if (item.grewRaised) resolveHealth(`resident-memory-grew.${item.id}`);
  loaded.delete(handle.id);
  if (item.token === flexBandBorrowerToken) flexBandBorrowerToken = null;
  if (memoryReadingDegraded) return;
  admitFromQueue();
}

/** Removes a queued request before it is admitted and settles its
 * promise refused; the request behind it becomes the head. */
export function withdraw(requestId: string): void {
  const index = queue.findIndex((entry) => entry.request.id === requestId);
  if (index < 0) return;
  const entry = queue[index]!;
  queue.splice(index, 1);
  reclaimSteps.delete(requestId);
  if (maxWindow.ownerId === requestId && maxWindow.state === "draining") closeMaxWindow();
  if (!entry.settled) {
    entry.settled = true;
    entry.resolve({ refused: true, reason: "Withdrawn." });
  }
}

export function queuePosition(id: string): number | null {
  const position = queue.findIndex((entry) => entry.request.id === id);
  return position < 0 ? null : position + 1;
}

export function getGovernorStatus(): GovernorStatus {
  return {
    totalMemoryBytes,
    capBytes: effectiveCapBytes(),
    freeMemoryBytes,
    availablePercent,
    pressure,
    memoryReadingDegraded,
    tier: activeTier,
    marginBytes: workingMargin(),
    loaded: [...loaded.values()].map(({ peakBaselineBytes: _baseline, runPeakBytes: _runPeak, recordedPeakBytes: _recorded, processBreaches: _breaches, keepAliveSeconds: _keepAlive, token: _token, evicting: _evicting, ...item }) => item),
    queue: queue.map((entry, index) => ({ id: entry.request.id, position: index + 1, kind: entry.request.kind, class: requestClass(entry.request), caller: entry.request.caller ?? "household", ...(entry.request.tier ? { tier: entry.request.tier } : {}) })),
  };
}

/** Test-only view of the in-flight eviction mark. */
export function __isEvictingForTests(id: string): boolean { return loaded.get(id)?.evicting ?? false; }

export interface StartGovernorOptions {
  pid: number;
  pollMs?: number;
  kind?: GovernorKind;
  totalMemory?: () => number;
  freeMemory?: () => number;
  processMemory?: (pid: number) => Promise<number | null>;
  memoryReader?: MemoryReader;
  loadInFlight?: () => boolean;
  /** Evicts a jit item; resolves false when nothing was unloaded (the
   * item stays counted and may be evicted on a later poll). */
  unload?: (id: string) => Promise<boolean | void> | boolean | void;
  restart?: (id: string) => Promise<void> | void;
  /** True while the process serves a request: a runaway restart waits
   * for it to finish unless the kernel reports critical pressure. */
  busy?: (id: string) => boolean;
  /** This run's peak rose (a healthy reading above the last one written
   * back, by at least `peakRecordStepBytes`): the caller stores it, so
   * the next admission starts from the latest run, not the first. */
  onPeak?: (id: string, processBytes: number) => void;
  /** A video job is held for memory and nothing lighter freed enough: the
   * caller restarts idle chat at a smaller window. Resolves false when
   * chat is busy (asked again next poll). */
  shrinkChat?: () => Promise<boolean>;
  /** No video job is waiting or running: put chat's full window back. */
  restoreChat?: () => Promise<boolean>;
  chatWindowShrunk?: () => boolean;
  /** SPLASH-MEM-01: a generator job is held and chat has grown past its admitted peak by enough to let it in: the caller
   * restarts chat between turns (owner's ruling 2026-11-12: allowed while idle, never mid-turn). Resolves false when chat
   * was busy or could not be restarted (asked again after `GovernorRules.chatOverageRetryMs`). */
  restartChat?: () => Promise<boolean>;
  /** Epoch milliseconds for the latest chat, STT, or TTS request. */
  lastInteractiveAt?: () => number | null;
  now?: () => number;
  tier?: GovernorTier;
}

let chatYieldBusy = false;
let lastChatOverageRestartAt = Number.NEGATIVE_INFINITY;
let chatOverageRestartCount = 0;
export function chatOverageRestarts(): number { return chatOverageRestartCount; }
let videoShrinkCount = 0;
let videoRestoreCount = 0;
let videoShrunkSince: string | null = null;
let videoShrinkMaxWaitSeconds = 600;
let videoQuietSeconds = 60;
let videoGoneSince: number | null = null;
export function videoWindowStats(): { shrinks: number; restores: number; shrunk_now: boolean; shrunk_since: string | null } {
  return { shrinks: videoShrinkCount, restores: videoRestoreCount, shrunk_now: videoShrunkSince !== null, shrunk_since: videoShrunkSince };
}

export function startGovernor(options: StartGovernorOptions): () => void {
  activeTier = options.tier ?? activeTier;
  let stopped = false;
  let systemBreaches = 0;
  const memoryReader = options.memoryReader ?? getMemoryReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (): void => {
    if (!stopped) timer = setTimeout(async () => { try { await poll(); } catch (error) { logger.appendLine(JSON.stringify({ event: "governor.poll_failed", error: error instanceof Error ? error.message : String(error) })); } finally { schedule(); } }, options.loadInFlight?.() ? 1_000 : options.pollMs ?? tuning.pollMs);
  };
  void poll().catch(() => {});
  schedule();

  function poll(): Promise<void> {
    // The first body of an idle governor starts at once (a caller that starts it and reads the ledger right away
    // sees its first reading); a body that arrives while another is running waits for it.
    const run = pollsInFlight === 0 ? pollBody() : pollChain.then(() => pollBody());
    pollsInFlight++;
    pollChain = run.catch(() => {}).finally(() => { pollsInFlight--; });
    return run;
  }

  async function pollBody(): Promise<void> {
    if (stopped) return;
    const reading = memoryReader.read();
    if (reading.degraded) {
      memoryReadingDegraded = true;
      lastDegradedProbeError = `The memory probe failed: ${(reading.probeError ?? "no detail was reported")}`;
      raise({ code: "memory-reading-unavailable", severity: "warning", title: "This computer's memory cannot be read right now", text: "The Stack keeps what is running but will not start anything new until the reading is back.", cause: lastDegradedProbeError, fix: { label: "Check again", action: "free_memory" } });
      return;
    }
    memoryReadingDegraded = false;
    lastDegradedProbeError = null;
    // A request nobody is waiting on any more no longer counts: drop its refusals and close the alert when no waiting request has been refused 3 times.
    for (const id of [...refusalCounts.keys()]) if (!queue.some((row) => !row.settled && row.request.id === id)) refusalCounts.delete(id);
    const longWaiter = queue.find((row) => !row.settled && Date.now() - row.queuedAt >= LONG_WAIT_ALERT_MS);
    if (longWaiter) raise({ code: "admission-refused-repeatedly", severity: "warning", title: "Work is waiting for memory", text: `${longWaiter.request.id} has waited over a minute. ${waitReasonFor(longWaiter.request)}`, cause: waitReasonFor(longWaiter.request), fix: { label: "Free memory", action: "free_memory" } });
    else if (![...refusalCounts.values()].some((count) => count >= 3)) resolveHealth("admission-refused-repeatedly");
    resolveHealth("memory-reading-unavailable");
    totalMemoryBytes = options.totalMemory?.() ?? reading.totalBytes;
    freeMemoryBytes = options.freeMemory?.() ?? reading.freeBytes;
    availablePercent = reading.availablePercent;
    const kernelPressure = reading.pressure;
    const floor = Math.max(totalMemoryBytes * tuning.systemLowWaterPct, tuning.systemLowWaterFloorBytes);
    const low = freeMemoryBytes < floor;
    systemBreaches = low ? systemBreaches + 1 : 0;
    pressurePolls = systemBreaches;
    const arithmeticPressure: MemoryPressure = systemBreaches >= tuning.systemSustainedPolls ? "warn" : "normal";
    pressure = kernelPressure === "critical" ? "critical" : kernelPressure === "warn" || arithmeticPressure === "warn" ? "warn" : "normal";
    if (pressure === "critical") {
      raise({ code: "memory-pressure-critical", severity: "critical", title: "Memory pressure is critical", text: "The governor is stopping work to protect this computer.", cause: "The kernel reported critical memory pressure.", fix: { label: "Free memory", action: "free_memory" } });
      resolveHealth("memory-pressure-warn");
    } else if (pressure === "warn") {
      raise({ code: "memory-pressure-warn", severity: "warning", title: "Memory pressure is tight", text: "New work may wait while the Stack frees memory.", cause: "The kernel or the governor watermark is under pressure.", fix: { label: "Free memory", action: "free_memory" } });
      resolveHealth("memory-pressure-critical");
    } else {
      resolveHealth("memory-pressure-warn");
      resolveHealth("memory-pressure-critical");
    }
    if (pressure !== "normal" && (systemBreaches === tuning.systemSustainedPolls || kernelPressure !== "normal")) emit({ id: "pressure", data: { pressure, free_memory_bytes: Math.round(freeMemoryBytes), floor_bytes: Math.round(floor), available_percent: Math.max(0, Math.min(100, availablePercent)) } });
    const processReader = options.processMemory ?? ((pid: number) => Promise.resolve(memoryReader.processMemoryBytes(pid)));
    const now = options.now?.() ?? Date.now();
    const unloadItem = options.unload ?? ((id: string) => unloadWarmWorker(id));
    for (const item of [...loaded.values()]) {
      // SPLASH-MEM-01: every poll reads the live bytes of the process this watch owns, baseline or not (Splash maps its
      // weights, so its baseline is never set), so the ledger shows what each item holds now and `overageBytes()` counts
      // growth past the admitted peak against the budget side of every admission.
      const live = item.pid === options.pid ? await processReader(options.pid) : null;
      if (item.pid === options.pid) item.liveBytes = live;
      // The watch compares this run's own reading; a reserved role is
      // never restarted, it is reported; a warm resident is restarted once idle.
      if (item.pid === options.pid && item.peakBaselineBytes !== null) {
        const measured = live;
        const limit = item.peakBaselineBytes * tuning.processSafetyMultiplier + tuning.processMinOverageBytes;
        if (measured !== null && measured > limit) {
          item.processBreaches++;
        } else {
          item.processBreaches = 0;
          if (item.grewRaised) {
            resolveHealth(`resident-memory-grew.${item.id}`);
            item.grewRaised = false;
          }
          if (measured !== null && measured > item.runPeakBytes) {
            item.runPeakBytes = measured;
            item.peakBytes = Math.max(item.peakBytes, measured);
          }
          if (item.runPeakBytes - item.recordedPeakBytes >= tuning.peakRecordStepBytes) {
            // A failed write (a locked store) must not stop this watch;
            // the peak counts as stored only once the write returned, so
            // the next healthy poll tries again.
            try { options.onPeak?.(item.id, item.runPeakBytes); item.recordedPeakBytes = item.runPeakBytes; } catch { /* retried on the next poll */ }
          }
        }
        const busy = options.busy?.(item.id) ?? false;
        if (item.kind === "resident" && item.processBreaches >= tuning.processSustainedPolls) {
          if (item.class === "reserved") {
            if (!item.grewRaised) {
              const label = ROLES[item.id as keyof typeof ROLES]?.label ?? item.id;
              const measuredBytes = measured ?? item.peakBaselineBytes;
              const gb = (bytes: number) => (bytes / GB).toFixed(1);
              decide("Kept", "It is using more memory than when it loaded; a reserved role is never restarted for memory.", item.id);
              emit({ id: "pressure", data: { pressure, reason: "process memory exceeded its measured peak", id: item.id, process_bytes: measured, limit_bytes: Math.round(limit), kept: true } });
              raise({ code: `resident-memory-grew.${item.id}`, severity: "warning", title: `${label} is using more memory than when it loaded`, text: "It keeps running. If this computer gets low on memory, the Stack frees other work first. Restart the engine to start it fresh.", cause: `${label} is using ${gb(measuredBytes)} GB, ${gb(measuredBytes - item.peakBaselineBytes)} GB more than the ${gb(item.peakBaselineBytes)} GB it used after loading.`, fix: { label: "Restart engine", action: "restart_engine" } });
              item.grewRaised = true;
            }
            item.processBreaches = tuning.processSustainedPolls;
          } else if (!busy || pressure === "critical") {
            emit({ id: "pressure", data: { pressure, reason: "process memory exceeded its measured peak", id: item.id, process_bytes: measured, limit_bytes: Math.round(limit) } });
            await options.restart?.(item.id);
            item.processBreaches = 0;
          }
        }
      }
      const idleLimit = ((idleTtlOverrides.get(item.id) ?? item.idleTtlSeconds) + item.keepAliveSeconds) * 1000;
      const idle = now - new Date(item.lastUsedAt).getTime() >= idleLimit;
      if (item.kind === "generator" && pressure === "critical") {
        if (maxWindow.ownerId === item.id) { closeMaxWindow(); decide("Released", "The Max job stopped because memory pressure became critical.", item.id, "max_window"); }
      }
      // Only a watch that can unload evicts: forgetting a jit item whose
      // process still runs would hide its memory from every admission.
      if ((item.kind === "jit" || (item.id === "image-pool" && item.kind !== "generator")) && item.class !== "reserved" && unloadItem && !options.busy?.(item.id) && !item.evicting && !item.pinned && (idle || pressure !== "normal")) {
        // Not awaited: an unload drains requests in flight, and this poll
        // (another process's RSS watch among them) never waits on it. The
        // entry goes when its own process is gone, never a newer one.
        item.evicting = true;
        const token = item.token;
        const unload = unloadItem;
        decide("Unloaded", pressure !== "normal" ? `Memory pressure is ${pressure}.` : "The model was idle.", item.id);
        void (async () => {
          let unloaded: boolean | void = undefined;
          try { unloaded = await unload(item.id); } catch { unloaded = false; }
          if (unloaded === false) {
            // DEV-BUDGET-01: the video worker's warm entry has no pid, so nothing can prove a process still holds it. When its owner
            // declined to unload (no worker left to stop) the entry still expires at its idle limit, so it cannot keep counting 60 GB.
            const expired = item.id === "video-worker" && item.pid === null && item.kind === "jit" && idle && !(options.busy?.(item.id) ?? false);
            if (expired && loaded.get(item.id) === item && item.token === token) { decide("Unloaded", "The video worker's idle time ran out and no process holds it.", item.id); loaded.delete(item.id); freeMemoryBytes += item.peakBytes; return; }
            item.evicting = false; return;
          }
          if (loaded.get(item.id) === item && item.token === token) { if (item.grewRaised) resolveHealth(`resident-memory-grew.${item.id}`); loaded.delete(item.id); freeMemoryBytes += item.peakBytes; }
        })();
      }
    }
    if (memoryReadingDegraded) return;
    // A generator job waiting for memory asks the idle coding engine to go
    // when that would make room (CODE-STACK-01 S2). The supervisor's unload
    // declines while a coding request is in flight, so a busy engine makes
    // the job wait; it is asked again on the next poll. Residents are never
    // asked: only items that declared `yieldsToGenerators` are.
    if (unloadItem && queue.length > 0) {
      // An entry the shrink ladder holds back (the yielding coding model itself, queued) is not the job it yields to.
      const head = queue.find((entry) => !entry.settled && !ladderHolds(entry.request));
        if (head && mayMakeRoom(head.request) && !heldByCodingMode(head.request)) {
        const yielding = [...loaded.values()].filter((item) => item.kind === "jit" && item.yieldsToGenerators && !item.evicting && !item.pinned);
        const headPeak = peakFor(head.request).bytes;
        if (yielding.length > 0 && !canAdmit(head.request, headPeak) && wouldAdmitAfterFreeing(head.request, headPeak, yielding.reduce((sum, item) => sum + item.peakBytes, 0))) {
          const unload = unloadItem;
          for (const item of yielding) {
            item.evicting = true;
            const token = item.token;
            void (async () => {
              let unloaded: boolean | void = undefined;
              try { unloaded = await unload(item.id); } catch { unloaded = false; }
              if (unloaded === false) { item.evicting = false; return; }
              decide("Unloaded", "A picture, video or music job was waiting and the model was idle.", item.id);
              if (loaded.get(item.id) === item && item.token === token) { if (item.grewRaised) resolveHealth(`resident-memory-grew.${item.id}`); loaded.delete(item.id); freeMemoryBytes += item.peakBytes; }
            })();
          }
        }
      }
    }
    // A video job still held after idle helpers were offered: chat is the
    // priority, but its window may shrink once for the length of the job
    // (DESIGN-chat-memory-yields-to-generators-2026-10-27). Video only.
    const activeQueue = queue.filter((entry) => !entry.settled && !ladderHolds(entry.request));
    const head = activeQueue[0];
    if (head && head.headSince === null) head.headSince = now;
    for (const entry of queue) if (entry !== head && !entry.settled) entry.headSince = null;
    const videoWaiting = activeQueue.some((entry) => entry.request.kind === "generator" && isMemoryHungryRole(entry.request.role));
    const videoRunning = [...loaded.values()].some((item) => item.kind === "generator" && isMemoryHungryRole(item.role));
    if (videoWaiting || videoRunning) videoGoneSince = null;
    else if (videoGoneSince === null) videoGoneSince = now;
    if (options.shrinkChat && !chatYieldBusy) {
      const interactiveAt = options.lastInteractiveAt?.() ?? null;
      const quietSeconds = head?.request.quietSeconds ?? 60;
      const maxWait = head?.request.quietMaxWaitSeconds === null ? Number.POSITIVE_INFINITY : head?.request.quietMaxWaitSeconds ?? 600;
      const quiet = interactiveAt === null || now - interactiveAt >= quietSeconds * 1000;
      const maxWaitPassed = head?.headSince !== null && head?.headSince !== undefined && now - head.headSince >= maxWait * 1000;
      const evictionPending = [...loaded.values()].some((item) => item.evicting);
      const reclaim = reclaimableItems(options.busy ?? (() => false), now);
      const reclaimable = reclaim.items;
      // An item inside its pool grace (MEM-SPACE-01) is about to go; the ladder is not empty yet.
      const reclaimPollBusy = (!unloadItem && reclaimable.length > 0) || reclaim.heldForGraceBytes > 0;
      if (head && head.request.caller !== "dev" && head.request.caller !== "test" && head.request.kind === "generator" && isMemoryHungryRole(head.request.role) && !codingModeActive && !canAdmit(head.request, peakFor(head.request).bytes) && !options.chatWindowShrunk?.() && !evictionPending && reclaimable.length === 0 && !reclaimPollBusy && (quiet || maxWaitPassed)) {
        videoShrinkMaxWaitSeconds = maxWait;
        videoQuietSeconds = quietSeconds;
        chatYieldBusy = true;
        void options.shrinkChat().then((done) => { if (done) { videoShrinkCount++; videoShrunkSince = new Date(options.now?.() ?? Date.now()).toISOString(); decide("Restarted", "A video job was waiting for memory, so chat was restarted once at a smaller window.", PRIMARY_ROLE); } }).catch(() => {}).finally(() => { chatYieldBusy = false; });
      } else if (options.restoreChat && options.chatWindowShrunk?.() && !videoWaiting && !videoRunning) {
        const quietSecondsRestore = videoQuietSeconds;
        const quietRestore = interactiveAt === null || now - interactiveAt >= quietSecondsRestore * 1000;
        const maxWaitRestore = videoGoneSince !== null && now - videoGoneSince >= videoShrinkMaxWaitSeconds * 1000;
        if ((quietRestore || maxWaitRestore) && !(options.busy?.(PRIMARY_ROLE) ?? false)) {
          chatYieldBusy = true;
          void options.restoreChat().then((done) => { if (done) { videoRestoreCount++; videoShrunkSince = null; decide("Restarted", "The video job is done, so chat has its full window back.", PRIMARY_ROLE); } }).catch(() => {}).finally(() => { chatYieldBusy = false; });
        }
      }
    }
    // SPLASH-MEM-01: a picture, video or song job is held, nothing lighter can be freed, and chat has grown past what it
    // was admitted for by enough to let the job in: chat is restarted between turns (its cache is the growth; the fresh
    // process starts at its admitted size). Owner's ruling 2026-11-12: allowed while idle, never mid-turn.
    if (options.restartChat && !chatYieldBusy && head && mayMakeRoom(head.request) && !codingModeActive && !canAdmit(head.request, peakFor(head.request).bytes)) {
      const chatOverage = overageOf(PRIMARY_ROLE);
      const interactiveAt = options.lastInteractiveAt?.() ?? null;
      const quietSeconds = head.request.quietSeconds ?? 60;
      const quiet = interactiveAt === null || now - interactiveAt >= quietSeconds * 1000;
      const evictionPending = [...loaded.values()].some((item) => item.evicting);
      const reclaimable = reclaimableItems(options.busy ?? (() => false), now);
      const retryDue = now - lastChatOverageRestartAt >= GovernorRules.chatOverageRetryMs;
      if (chatOverage > 0 && quiet && retryDue && !evictionPending && reclaimable.items.length === 0 && reclaimable.heldForGraceBytes === 0 && !(options.busy?.(PRIMARY_ROLE) ?? false) && wouldAdmitAfterFreeing(head.request, peakFor(head.request).bytes, chatOverage)) {
        chatYieldBusy = true;
        lastChatOverageRestartAt = now;
        const waiting = head.request.id;
        void options.restartChat().then((done) => { if (done) { chatOverageRestartCount++; decide("Restarted", `A ${head.request.role ?? "generator"} job was waiting and chat had grown ${(chatOverage / GB).toFixed(1)} GB past its admitted size, so chat was restarted between turns.`, PRIMARY_ROLE); reclaim(waiting, "restart_chat", PRIMARY_ROLE, chatOverage, now); } }).catch(() => {}).finally(() => { chatYieldBusy = false; });
      }
    }
    // SHRINK-LADDER-01: Reduced, the pauses and chat off for a job nothing lighter could let in, and undoing them after.
    ladderTick(now, unloadItem);
    // Every poll tries the queue head, not only on a pressure or floor edge:
    // a request can be queued by the working margin alone (free dipped under
    // peak + margin while an engine loaded) with neither edge ever firing.
    if (queue.length > 0) {
      const maxOwner = maxWindow.state === "draining" ? queue.find((entry) => !entry.settled && entry.request.id === maxWindow.ownerId) : undefined;
      if (maxOwner) {
        const wasTripped = reducedWatch.ownerId === maxOwner.request.id && reducedWatch.tripped;
        if (!wasTripped && lookAtReducedNeed(maxOwner.request)) notifyMaxWindow("draining", maxOwner.request.id, maxOwner.request);
        const draining = [...loaded.values()].some((item) => item.kind === "generator" || (item.class !== "reserved" && (options.busy?.(item.id) ?? false)));
        const busyNow = options.busy ?? (() => false);
        const shrinkPending = isMemoryHungryRole(maxOwner.request.role) && Boolean(options.shrinkChat) && !options.chatWindowShrunk?.() && liveReducedFreedBytes() > 0;
        const helpable = draining || drainCanStillBeHelped(maxOwner, busyNow, shrinkPending, now);
        if (!draining && canAdmit(maxOwner.request, peakFor(maxOwner.request).bytes)) {
          drainStuck = null;
          const at = queue.indexOf(maxOwner); queue.splice(at, 1); settleAdmission(maxOwner);
        } else if (drainIsStuck(maxOwner, helpable, now)) {
          failDrainNeverFits(maxOwner);
        } else {
          // MAX-WAIT-REASON-01: the window's one latest step names what the Max job really waits for. "window_drain" stays only while a generator or a busy
          // item still runs; once none does, the job waits for the computer itself ("window_wait"), and the status must not claim running jobs.
          reclaim(maxOwner.request.id, draining ? "window_drain" : "window_wait", "", 0);
        }
      }
      admitFromQueue();
      const head = (maxWindow.state === "draining" ? queue.find((entry) => entry.request.id === maxWindow.ownerId) : undefined) ?? (ladderActive() ? queue.find((entry) => !entry.settled && !ladderHolds(entry.request)) : queue[0]);
      if (head && unloadItem && !head.settled && !canAdmit(head.request, peakFor(head.request).bytes)) {
        const required = peakFor(head.request).bytes;
        const room = roomAfterEvictionForTier(head.request, (id) => options.busy?.(id) ?? false, now);
        if (!room.fitsCap && head.request.tier) { /* capped tier cannot be fixed by eviction */ }
        else if (room.roomBytes < required && [...loaded.values()].some((item) => item.class === "warm" && item.kind !== "generator" && !item.pinned && !item.evicting && !(options.busy?.(item.id) ?? false))) {
          // A warm worker (the picture pool, or an idle video worker after a clip) inside its grace is a reclaim in progress, not a refusal: the wait names it so the
          // admission keeps waiting (up to 5 minutes) until the grace ends and the worker unloads. Only a worker whose bytes would make room is named.
          const inGrace = [...loaded.values()].filter((item) => item.class === "warm" && item.kind !== "generator" && !item.pinned && !item.evicting && !(options.busy?.(item.id) ?? false) && now - new Date(item.lastUsedAt).getTime() < GovernorRules.warmEvictionGraceMs);
          const held = inGrace.find((item) => item.id === "image-pool") ?? (room.roomBytes + inGrace.reduce((sum, item) => sum + item.peakBytes, 0) >= required ? inGrace[0] : undefined);
          if (held) reclaim(head.request.id, "pool_idle_wait", held.id, held.peakBytes, now);
        } else if (room.roomBytes >= required) {
          let available = admissionRoomBytes();
          for (const id of room.evictionOrder) {
            if (available >= required) break;
            const item = loaded.get(id);
            if (!item || item.evicting) continue;
            reclaim(head.request.id, id === "image-pool" ? "evict_pool" : "evict_idle", id, item.peakBytes, now);
            item.evicting = true;
            const token = item.token;
            const unload = unloadItem;
            void (async () => {
              let unloaded: boolean | void = undefined;
              try { unloaded = await unload(id); } catch { unloaded = false; }
              if (unloaded === false) { item.evicting = false; return; }
              decide("Unloaded", `The ${requestClass(head.request)} request needed room.`, id);
              if (loaded.get(id) === item && item.token === token) { if (item.grewRaised) resolveHealth(`resident-memory-grew.${item.id}`); loaded.delete(id); freeMemoryBytes += item.peakBytes; }
            })();
            available += item.peakBytes;
          }
        }
      }
    }
  }

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export function __setGovernorTuningForTestsOnly(overrides: Partial<GovernorTuning> & { totalMemoryBytes?: number; freeMemoryBytes?: number; tier?: GovernorTier }): void {
  tuning = { ...tuning, ...overrides };
  if (overrides.totalMemoryBytes !== undefined) totalMemoryBytes = overrides.totalMemoryBytes;
  if (overrides.freeMemoryBytes !== undefined) freeMemoryBytes = overrides.freeMemoryBytes;
  if (overrides.tier) activeTier = overrides.tier;
}

export function __resetGovernorForTests(): void {
  pollChain = Promise.resolve();
  pollsInFlight = 0;
  chatYieldBusy = false;
  lastChatOverageRestartAt = Number.NEGATIVE_INFINITY; chatOverageRestartCount = 0;
  videoShrinkCount = 0; videoRestoreCount = 0; videoShrunkSince = null; videoShrinkMaxWaitSeconds = 600; videoQuietSeconds = 60; videoGoneSince = null;
  codingModeActive = false;
  metalCapBytes = null;
  budgetPercent = 100;
  tuning.osMarginBytes = GovernorRules.osMarginBytes;
  admissionGate = null;
  loaded.clear();
  flexBandBorrowerToken = null;
  idleTtlOverrides.clear();
  queue.length = 0;
  refusalCounts.clear();
  decisions.length = 0;
  reclaimSteps.clear();
  maxWindow = { state: "none", ownerId: null, since: null };
  drainStuck = null; reducedSwapFailed = false;
  ladderEnabled = true; ladderActions = null; ladderBusy = false; clearLadder();
  reducedWatch = { ownerId: null, looks: 0, tripped: false, last: null };
  tuning = {
    pollMs: GovernorRules.pollMs,
    idleTtlSeconds: GovernorRules.idleTtlSeconds,
    queueMax: GovernorRules.queueMax,
    drainNeverFitMs: GovernorRules.drainNeverFitMs,
    backfillMaxWaitMs: GovernorRules.backfillMaxWaitMs,
    systemLowWaterPct: GovernorRules.systemLowWaterPct,
    systemLowWaterFloorBytes: GovernorRules.systemLowWaterFloorBytes,
    systemSustainedPolls: GovernorRules.systemSustainedPolls,
    processSafetyMultiplier: GovernorRules.processSafetyMultiplier,
    processMinOverageBytes: GovernorRules.processMinOverageBytes,
    processSustainedPolls: GovernorRules.processSustainedPolls,
    peakRecordStepBytes: GovernorRules.peakRecordStepBytes,
    osMarginBytes: GovernorRules.osMarginBytes,
  };
  activeTier = SMALLEST_PROFILE;
  const reading = getMemoryReader().read();
  totalMemoryBytes = reading.totalBytes;
  freeMemoryBytes = reading.freeBytes;
  availablePercent = reading.availablePercent;
  pressure = "normal";
  pressurePolls = 0;
  memoryReadingDegraded = false;
  lastDegradedProbeError = null;
  runState = "running";
}
