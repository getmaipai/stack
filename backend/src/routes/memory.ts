import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { memoryWatchdog } from "@/lib/memoryWatchdog";
import { heavyGate } from "@/lib/heavyGate";
import { listReclaimable, runReclaim } from "@/lib/reclaim";
import { readFileSync, readdirSync, statSync } from "@/lib/fs";
import { join } from "node:path";
import { logsDir } from "@/lib/paths";
import { isReducedChat } from "@/lib/reducedChatLease";
import { admit, getGovernorStatus, getMaxWindow, isCodingHoldId, queuePosition, release, withdraw, type AdmissionCaller, type GovernorHandle } from "@/lib/governor";
import { __resetCodingTiersForTests, codingAdmitted, codingHoldState, dropCoding, holdCoding, refreshCoding } from "@/lib/codingTier";
import { dailyResources } from "@/lib/dailyResources";
const leaseHandles = new Map<string, LeaseEntry>();
let leaseTtlMs = 15 * 60_000;
/** Tests shorten the lease lifetime; null restores 15 minutes. */
export function __setLeaseTtlForTests(ms: number | null): void { leaseTtlMs = ms ?? 15 * 60_000; }
export function __resetLeasesForTests(): void { for (const entry of leaseHandles.values()) clearTimeout(entry.timer); leaseHandles.clear(); __resetCodingTiersForTests(); leaseTtlMs = 15 * 60_000; }
type CodingTier = "standard" | "boost" | "max";
/** A lease is either a slot of its own (`requestId`) or a holder of the coding feature's level (`coding`). */
type LeaseEntry = { handle?: GovernorHandle; timer: ReturnType<typeof setTimeout>; requestId: string; coding?: CodingTier; bytes: number; expiresAt: string };
/** Gives a lease back: an admitted one is released, a queued one is withdrawn. A queued lease that is admitted later is caught in leaseCreate and released there. */
function dropLease(lease: string): boolean {
  const entry = leaseHandles.get(lease);
  if (!entry) return false;
  clearTimeout(entry.timer); leaseHandles.delete(lease);
  if (entry.coding) dropCoding(lease); else if (entry.handle) release(entry.handle); else withdraw(entry.requestId);
  return true;
}
/** Where a coding lease stands: Standard holds nothing; Boost and Max share one hold. */
function codingState(tier: CodingTier): { admitted: boolean; position: number | null; bytes: number } {
  return tier === "standard" ? { admitted: true, position: null, bytes: 0 } : codingHoldState();
}
function armLeaseTimer(lease: string, entry: LeaseEntry): void { entry.expiresAt = new Date(Date.now() + leaseTtlMs).toISOString(); entry.timer = setTimeout(() => { dropLease(lease); }, leaseTtlMs); entry.timer.unref?.(); }

const Level = z.enum(["normal", "warn", "critical"]);
const MemorySchema = z.object({
  video_window: z.object({ shrinks: z.number(), restores: z.number(), shrunk_now: z.boolean(), shrunk_since: z.string().nullable() }).openapi({ description: "Video-triggered chat window shrink and restore counts and current state." }),
  watchdog: z.object({ enabled: z.boolean(), level: Level, since: z.string(), reserve_bytes: z.number(), generation_paused: z.boolean(), chat_paged_out: z.boolean(), survivors_stopped: z.number() }),
  ledger: z.object({ reserved_bytes: z.number(), warm_bytes: z.number(), burst_bytes: z.number(), budget_bytes: z.number(), working_margin_bytes: z.number(), free_bytes: z.number(), queue_depth: z.object({ reserved: z.number(), warm: z.number(), burst: z.number() }), chat_paged_out: z.boolean(),
    overage_bytes: z.number().openapi({ description: "SPLASH-MEM-01: bytes loaded items hold beyond what they were admitted for, summed; the budget side of admission subtracts it." }),
    items: z.array(z.object({ id: z.string(), class: z.enum(["reserved", "warm", "burst"]), peak_bytes: z.number(), live_bytes: z.number().nullable(), overage_bytes: z.number() })).openapi({ description: "Each loaded item: its admitted peak, its latest live reading (null until its watch read it) and the growth past its peak, so an admin sees which engine grew, never one aggregate." }) }),
  memory: z.object({ total_bytes: z.number(), available_bytes: z.number(), free_bytes: z.number(), wired_bytes: z.number(), compressor_bytes: z.number(), swap_used_bytes: z.number(), swap_total_bytes: z.number(), swap_growth_bytes_30s: z.number(), pressure_level: z.number(), pressure: z.string(), sampled_at: z.string() }).nullable(),
  stack: z.object({ bytes: z.number().openapi({ description: "Total measured memory for Stack processes; macOS includes physical footprint and graphics memory, with ps RSS as fallback." }), tmp_bytes: z.number(), unaccounted_bytes: z.number().openapi({ description: "Stack process memory above loaded model peaks." }), unregistered: z.object({ count: z.number(), bytes: z.number() }).openapi({ description: "Older Stack descendants absent from the owned process registry." }), processes: z.array(z.object({ pid: z.number(), name: z.string(), bytes: z.number().openapi({ description: "Measured process memory, including macOS physical footprint and graphics memory; ps RSS is the fallback." }) })) }),
  dev_load: z.object({ others_bytes: z.number(), processes: z.array(z.object({ name: z.string(), bytes: z.number() }))}).openapi({ description: "MEM-SPACE-05: what other programs hold beside the Stack. Process byte values use measured process memory, including macOS physical footprint and graphics memory, with ps RSS as fallback. `processes` names the big ones (name and bytes only) and is empty when nothing is flagged." }),
  top_consumers: z.array(z.object({ pid: z.number(), name: z.string(), bytes: z.number().openapi({ description: "Measured process memory, including macOS physical footprint and graphics memory; ps RSS is the fallback." }), stack: z.boolean() })),
  non_stack_bytes: z.number().openapi({ description: "Total measured memory for processes outside the Stack tree, including macOS physical footprint and graphics memory; ps RSS is the fallback." }),
  isolation: z.object({ enabled: z.boolean(), paused_now: z.number(), interactive_in_flight: z.number(), pauses: z.number(), resumes: z.number(), forced_resumes: z.number(), paused_seconds: z.number() }).openapi({ description: "ISOLATION-01: heavy workers (picture, video, music, image tools) are stopped while a chat or voice request is in flight and continued after it. paused_now is how many are stopped this moment; paused_seconds is the total since the Stack started." }),
  reduced_chat: z.boolean().openapi({ description: "Whether chat is on the smaller Reduced model right now (the Stack's own state, for Home's notice)." }),
  max_window: z.object({ state: z.enum(["none", "draining", "open"]), owner: z.string().nullable(), since: z.string().nullable() }).openapi({ description: "TIER-STATUS-01: the governor's own Max window. `draining`: a Max job waits for running work to finish; `open`: it holds the computer. `owner` is the job id. Home reads this for its Status line and Stop button." }),
  admission_queue: z.array(z.object({ id: z.string(), position: z.number(), kind: z.string(), caller: z.enum(["household", "dev", "test"]) })).openapi({ description: "Requests waiting for memory, including whether each came from the household or development/testing." }),
  profile_leases: z.array(z.object({ profile: z.literal("coding"), tier: z.enum(["standard", "boost", "max"]), bytes: z.number(), admitted: z.boolean(), expires_at: z.string() })).openapi({ description: "Active and queued coding level leases; Boost and Max leases share one reservation, whose bytes each reports. No lease ids are exposed here." }),
  recent_actions: z.array(z.object({ at: z.string(), level: Level, action: z.string(), detail: z.string() })),
  history: z.array(z.object({ at: z.string(), available_bytes: z.number(), swap_used_bytes: z.number(), pressure_level: z.number() })),
});

const route = createRoute({
  method: "get", path: "/", tags: ["Memory"], summary: "The whole computer's memory and what the watchdog is doing about it",
  responses: { 200: { content: { "application/json": { schema: MemorySchema } }, description: "The latest 5-second sample (available, free, wired, compressed memory, swap and its recent growth, the kernel's pressure level), the watchdog's level and reserve, whether picture and video making is paused, the Stack's own processes, the biggest memory users on the computer by name (the Stack's and not), and the watchdog's recent actions. Read only." } },
});

function maxWindowView() { const w = getMaxWindow(); return { state: w.state, owner: w.ownerId, since: w.since === null ? null : new Date(w.since).toISOString() }; }
export const memoryRoutes = apiRouter<AppEnv>();
memoryRoutes.openapi(route, (c) => {
  const queue = getGovernorStatus().queue.map(({ id, position, kind, caller }) => ({ id: isCodingHoldId(id) ? "coding-lease" : id, position, kind, caller }));
  const profileLeases = [...leaseHandles.values()].filter((entry) => entry.coding).map((entry) => { const { admitted, bytes } = codingState(entry.coding!); return { profile: "coding" as const, tier: entry.coding!, bytes, admitted, expires_at: entry.expiresAt }; });
  return c.json({ ...memoryWatchdog().report(), isolation: heavyGate.status(), reduced_chat: isReducedChat(), max_window: maxWindowView(), admission_queue: queue, profile_leases: profileLeases }, 200);
});

const leaseAnswer = z.object({ lease: z.string(), admitted: z.boolean(), position: z.number().nullable(), tier: z.enum(["standard", "boost", "max"]).optional(), bytes: z.number().optional(), reason: z.string().optional() });
const leaseBody = z.object({ id: z.string().min(1).max(120), role: z.string().optional(), bytes: z.number().int().positive().optional(), profile: z.enum(["coding", "coding-max"]).optional(), tier: z.enum(["standard", "boost", "max"]).optional(), wait: z.boolean().default(false) })
  .refine((body) => body.profile !== undefined || body.bytes !== undefined, { message: "bytes is required without a profile" })
  .refine((body) => body.profile !== "coding" || (body.tier !== undefined && body.bytes === undefined && body.role === undefined), { message: "profile coding takes a tier (standard, boost or max) and no bytes or role" });
const leaseCreate = createRoute({ method: "post", path: "/admission-leases", tags: ["Memory"], summary: "Queue for a memory slot", description: "Bench and test scripts must take a lease before starting memory intensive work. Send x-stack-caller: dev or test. Household work always has priority; dev/test leases never trigger Reduced chat. A coding tool sends profile `coding` with a tier, never a byte count: standard holds nothing; boost holds this computer's working room and Boost and Max picture, video and music jobs wait; max holds all the memory that can be spared, unloads idle models and makes new work wait, never past the memory margins. `coding-max` is the older spelling of the max tier. The level ends when its lease is released or not renewed.", request: { body: { content: { "application/json": { schema: leaseBody } } } }, responses: { 200: { content: { "application/json": { schema: leaseAnswer } }, description: "The lease was admitted." }, 202: { content: { "application/json": { schema: leaseAnswer } }, description: "The lease is queued with its current position and reason when available." }, 503: { content: { "application/json": { schema: z.object({ error: z.string() }) } }, description: "The governor refused the lease with a reason." } } });
const leaseRelease = createRoute({ method: "delete", path: "/admission-leases/{id}", tags: ["Memory"], summary: "Release a memory slot", request: { params: z.object({ id: z.string() }) }, responses: { 200: { content: { "application/json": { schema: z.object({ released: z.boolean() }) } }, description: "The lease was released." } } });
const leaseRenew = createRoute({ method: "post", path: "/admission-leases/{id}/renew", tags: ["Memory"], summary: "Renew a memory slot and poll admission", request: { params: z.object({ id: z.string() }) }, responses: { 200: { content: { "application/json": { schema: z.object({ renewed: z.boolean(), admitted: z.boolean(), position: z.number().nullable(), bytes: z.number().optional() }) } }, description: "The lease was renewed; admitted and position report its current governor state." } } });
const RESERVED_TEXT = "The lease has its memory reservation.";
const WAITING_TEXT = "Waiting for enough free memory to reserve this lease.";
memoryRoutes.openapi(leaseCreate, async (c) => {
  const body = c.req.valid("json");
  const header = c.req.header("x-stack-caller");
  const caller: AdmissionCaller = header === "test" ? "test" : "dev";
  const lease = crypto.randomUUID();
  const entry: LeaseEntry = { timer: undefined as unknown as ReturnType<typeof setTimeout>, requestId: `script-lease:${lease}`, bytes: body.bytes ?? 0, expiresAt: "" };
  if (body.profile) {
    const tier: CodingTier = body.profile === "coding-max" ? "max" : body.tier!;
    entry.coding = tier;
    if (tier !== "standard") {
      const held = await holdCoding(lease, tier, caller);
      if (!held.ok) return c.json({ error: held.reason }, 503);
    }
    leaseHandles.set(lease, entry);
    armLeaseTimer(lease, entry);
    if (body.wait && tier !== "standard") await codingAdmitted();
    const state = codingState(tier);
    return c.json({ lease, tier, ...state, reason: state.admitted ? RESERVED_TEXT : WAITING_TEXT }, state.admitted ? 200 : 202);
  }
  const answer = await admit({ id: entry.requestId, role: body.role, kind: "generator", requestedBytes: entry.bytes, ...(body.tier ? { tier: body.tier } : {}), caller });
  if ("refused" in answer) return c.json({ error: answer.reason }, 503);
  if (!("queued" in answer)) entry.handle = answer;
  leaseHandles.set(lease, entry);
  armLeaseTimer(lease, entry);
  if (!("queued" in answer)) return c.json({ lease, admitted: true, position: null }, 200);
  // A queued lease is admitted later whether or not the script waits: capture that admission, and give it back at once when the lease was released or expired meanwhile (a withdraw does nothing once a request is admitted).
  const settled = answer.admitted.then((result) => {
    if ("refused" in result) { if (leaseHandles.get(lease) === entry) { clearTimeout(entry.timer); leaseHandles.delete(lease); } return result; }
    if (leaseHandles.get(lease) === entry) entry.handle = result; else release(result);
    return result;
  });
  if (!body.wait) return c.json({ lease, admitted: false, position: answer.position }, 202);
  const result = await settled;
  if ("refused" in result) return c.json({ error: result.reason }, 503);
  return c.json({ lease, admitted: true, position: null }, 200);
});
memoryRoutes.openapi(leaseRelease, (c) => c.json({ released: dropLease(c.req.valid("param").id) }, 200));
memoryRoutes.openapi(leaseRenew, async (c) => {
  const lease = c.req.valid("param").id;
  const entry = leaseHandles.get(lease);
  if (!entry) return c.json({ renewed: false, admitted: false, position: null }, 200);
  clearTimeout(entry.timer); armLeaseTimer(lease, entry);
  if (entry.coding) {
    if (entry.coding !== "standard") await refreshCoding();
    return c.json({ renewed: true, ...codingState(entry.coding) }, 200);
  }
  return c.json({ renewed: true, admitted: entry.handle !== undefined, position: entry.handle ? null : queuePosition(entry.requestId) }, 200);
});

const DailySchema = z.object({ days: z.array(z.object({
  date: z.string().openapi({ description: "Local calendar date." }),
  chat_restarts_by_cause: z.record(z.string(), z.number()).openapi({ description: "Chat restarts counted by cause." }),
  engine_stops_by_cause: z.record(z.string(), z.number()).openapi({ description: "Engine stops counted by cause." }),
  pauses: z.number().openapi({ description: "Isolation pauses." }),
  resumes: z.number().openapi({ description: "Isolation resumes." }),
  forced_resumes: z.number().openapi({ description: "Forced isolation resumes." }),
  paused_seconds: z.number().openapi({ description: "Seconds recorded while isolation resumed." }),
  memory_actions: z.record(z.string(), z.number()).openapi({ description: "Watchdog actions counted by action." }),
  shrinks: z.number().openapi({ description: "Chat window shrinks." }),
  restores: z.number().openapi({ description: "Chat window restores." }),
  survivors_stopped: z.number().openapi({ description: "Surviving processes stopped." }),
  sweeps: z.object({ runs: z.number().openapi({ description: "Completed sweeps." }), freed_bytes: z.number().openapi({ description: "Bytes freed by sweeps." }) }),
  canary_restarts: z.number().openapi({ description: "Restarts requested by canaries." }),
  speech_runaways: z.number().openapi({ description: "Spoken replies cut off because the audio ran far past what the text could take." }),
})) });
const dailyRoute = createRoute({
  method: "get", path: "/daily", tags: ["Memory"], summary: "Daily resource events from the Stack log",
  request: { query: z.object({ days: z.coerce.number().int().min(1).max(14).default(2).openapi({ description: "Number of local calendar days to report, from today backward." }) }) },
  responses: { 200: { content: { "application/json": { schema: DailySchema } }, description: "Daily counts from available Stack log files, read only." } },
});
memoryRoutes.openapi(dailyRoute, (c) => {
  const logs = logsDir;
  let files: string[] = [];
  try {
    files = readdirSync(logs).filter((name) => name === "stack.log" || /^stack\.log\.\d{4}-/.test(name)).sort().reverse();
  } catch { /* Missing log directory means zero counts. */ }
  const lines: string[] = [];
  let remaining = 5 * 1024 * 1024;
  for (const name of files) {
    if (remaining <= 0) break;
    const path = join(logs, name);
    try {
      const size = statSync(path).size;
      if (!statSync(path).isFile()) continue;
      const length = Math.min(size, remaining);
      const content = readFileSync(path).subarray(Math.max(0, size - length)).toString("utf8");
      lines.push(...content.split("\n").slice(size > length ? 1 : 0));
      remaining -= length;
    } catch { /* A rotated file may disappear during the read. */ }
  }
  return c.json({ days: dailyResources(lines, c.req.valid("query").days, new Date()) }, 200);
});

const ReclaimItem = z.object({ id: z.string(), kind: z.enum(["reserved", "warm", "burst"]), bytes: z.number() });
const reclaimListRoute = createRoute({
  method: "get", path: "/reclaim", tags: ["Memory"], summary: "What the Stack could unload right now to make space (MEM-SPACE-03)",
  description: "Idle items the Stack loaded itself, in the order they would go: finished burst workers first, then idle warm models. Never chat, never an item in use, never a process the Stack does not own. A warm item is listed only after 2 minutes idle; the bytes still inside that grace are in `held_for_grace_bytes`. Ids and byte counts only.",
  responses: { 200: { content: { "application/json": { schema: z.object({ items: z.array(ReclaimItem), total_bytes: z.number(), held_for_grace_bytes: z.number() }) } }, description: "The items that could go now." } },
});
const reclaimRunRoute = createRoute({
  method: "post", path: "/reclaim", tags: ["Memory"], summary: "Unload the idle items to make space (MEM-SPACE-04)",
  description: "Unloads what `GET /reclaim` lists, one at a time. An item that became busy stays loaded and is not counted. A second call while one is running unloads nothing.",
  responses: { 200: { content: { "application/json": { schema: z.object({ unloaded: z.number(), freed_bytes: z.number() }) } }, description: "How many items were unloaded and the memory they held." } },
});
memoryRoutes.openapi(reclaimListRoute, async (c) => c.json(await listReclaimable(), 200));
memoryRoutes.openapi(reclaimRunRoute, async (c) => c.json(await runReclaim(), 200));
