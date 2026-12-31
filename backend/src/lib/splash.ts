// Which engine serves the coding role, and what Splash needs from the machine
// (CODE-STACK-01 S5a). Pure except for the failure memory, which a restart of the
// coding engine clears (the chat and voice engines' rule).
//
// The owner's decisions (2026-10-18): Splash serves coding on Apple silicon where it
// runs, llama-server everywhere else and as the fallback; the 64 GB tier uses Splash
// unmeasured, the governor refusing when it does not fit. Splash's own floor is an
// M3 or newer, macOS 26.4 or later and 36 GB of memory (the catalog entry and the
// ENGINE-SPLASH-01 row); the Stack adds the tier rule (p64 and p128, the tiers that
// bind a coding model at all).
import type { GovernorTier } from "@/lib/governor";
import type { CodingEngine } from "@/lib/engineCatalog";
import { splashSpec } from "@/engines/splash/spec";

export const CODING_ENGINE_SETTING = "stack.engines.coding.engine";
export const CODING_ENGINE_CHOICES = ["auto", "llama-server", "splash"] as const;
export type CodingEngineSetting = typeof CODING_ENGINE_CHOICES[number];

// The values live in src/engines/splash/engine.json (ENGINESPEC-STACK-01); these names stay so every caller reads one spelling.
export const SPLASH_MIN_MEMORY_GB: number = splashSpec().floors.memory_gb;
export const SPLASH_MIN_CHIP_GENERATION: number = splashSpec().floors.chip_generation;
export const SPLASH_MIN_MACOS: readonly [number, number] = splashSpec().floors.macos;
export const SPLASH_TIERS: readonly GovernorTier[] = splashSpec().tiers;
/** Reasoning effort Splash applies to a request that sets none (the benchmark's setting: 10 of 10 at medium with a 2,000-token budget). */
export const SPLASH_REASONING_EFFORT: string = splashSpec().defaults.reasoning_effort;
export const SPLASH_EFFORT_LEVELS = splashSpec().effort_levels as Record<"boost" | "max", { thinking_budget_tokens: number; reasoning_effort: string }>;

/** What the machine says about itself, gathered once at the daemon's start. */
export interface SplashFacts {
  platform: string;
  arch: string;
  /** 5 for an M5 Max; null when the chip is unknown or not an Apple M chip. */
  chipGeneration: number | null;
  chipName: string | null;
  memoryGb: number;
  /** `sw_vers -productVersion`, e.g. "26.4" or "27.0.1". */
  osVersion: string | null;
  tier: GovernorTier | undefined | null;
}

/** [major, minor] of a macOS version string, or null when it cannot be read. */
export function macosVersion(osVersion: string | null | undefined): [number, number] | null {
  const match = /^(\d+)(?:\.(\d+))?/.exec((osVersion ?? "").trim());
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : null;
}

/** The plain reason Splash cannot run on this machine, or null when it can. */
export function splashUnsupportedReason(facts: SplashFacts): string | null {
  if (facts.platform !== "darwin" || facts.arch !== "arm64") return "Splash runs on Apple silicon Macs only.";
  if (facts.chipGeneration === null) return `The Stack could not tell which Apple chip this Mac has${facts.chipName ? ` (${facts.chipName})` : ""}, and Splash needs an M3 or newer.`;
  if (facts.chipGeneration < SPLASH_MIN_CHIP_GENERATION) return `Splash needs an M3 chip or newer; this Mac has an M${facts.chipGeneration}.`;
  if (facts.memoryGb + 0.5 < SPLASH_MIN_MEMORY_GB) return `Splash needs ${SPLASH_MIN_MEMORY_GB} GB of memory or more; this Mac has ${Math.round(facts.memoryGb)} GB.`;
  const macos = macosVersion(facts.osVersion);
  if (!macos) return `The Stack could not read this Mac's macOS version, and Splash needs macOS ${SPLASH_MIN_MACOS[0]}.${SPLASH_MIN_MACOS[1]} or later.`;
  if (macos[0] < SPLASH_MIN_MACOS[0] || (macos[0] === SPLASH_MIN_MACOS[0] && macos[1] < SPLASH_MIN_MACOS[1])) return `Splash needs macOS ${SPLASH_MIN_MACOS[0]}.${SPLASH_MIN_MACOS[1]} or later; this Mac runs ${facts.osVersion}.`;
  if (!facts.tier || !SPLASH_TIERS.includes(facts.tier)) return "Splash serves the coding role on computers with 64 GB of memory or more.";
  return null;
}

/** Whether Splash's draft model is worth having on this machine: Apple silicon, and not a chip known to be older than an M3. An unread chip counts as possible, so the disk plan the clients copy before a Stack exists (docs/disk-plan.json) is the same everywhere; the daemon reads the chip at its start, before any plan is built. */
export function splashDraftPossible(target: { platform: string; arch: string }, chip: { generation: number | null } | null): boolean {
  if (target.platform !== "darwin" || target.arch !== "arm64") return false;
  return chip === null || (chip.generation !== null && chip.generation >= SPLASH_MIN_CHIP_GENERATION);
}

/** The same for the first-run plan, which also needs a tier that binds the coding model. */
export function splashDraftWanted(target: { platform: string; arch: string }, tier: string, chip: { generation: number | null } | null): boolean {
  return (SPLASH_TIERS as readonly string[]).includes(tier) && splashDraftPossible(target, chip);
}

/** What the setting asks for; anything unknown is `auto`. */
export function requestedCodingEngine(setting: unknown): CodingEngineSetting {
  return setting === "llama-server" || setting === "splash" ? setting : "auto";
}

const failures = { count: 0, reason: "" };
/** A Splash start failed; coding stays on llama-server until the coding engine is restarted. */
export function markCodingEngineFailed(reason: string): void { failures.count++; failures.reason = reason; }
export function clearCodingEngineFailures(): void { failures.count = 0; failures.reason = ""; }
export function codingEngineFailure(): { count: number; reason: string } | null { return failures.count > 0 ? { ...failures } : null; }

export interface CodingEngineChoice {
  /** The engine the next start runs. */
  engine: CodingEngine;
  /** What the setting asked for. */
  requested: CodingEngineSetting;
  /** Why the engine is not the faster one though it was wanted (a plain sentence); null when nothing is amiss, including on a machine Splash never runs on. */
  reason: string | null;
}

export function resolveCodingEngine(options: { setting: unknown; facts: SplashFacts; splashInstalled: boolean; draftReady: boolean; modelReady: boolean }): CodingEngineChoice {
  const requested = requestedCodingEngine(options.setting);
  if (requested === "llama-server") return { engine: "llama-server", requested, reason: null };
  const unsupported = splashUnsupportedReason(options.facts);
  // On a Mac Splash cannot run on, `auto` is simply llama-server; an admin who forced Splash is told why it is not running.
  if (unsupported) return { engine: "llama-server", requested, reason: requested === "splash" ? `${unsupported} Coding uses llama-server.` : null };
  const failure = codingEngineFailure();
  if (failure) return { engine: "llama-server", requested, reason: `Splash did not start (${failure.reason}), so coding is using the slower engine, llama-server. Restart the coding engine to try Splash again.` };
  if (!options.splashInstalled) return { engine: "llama-server", requested, reason: "Splash, the faster coding engine, is not installed on this computer yet, so coding is using llama-server. Install it from Settings." };
  if (!options.modelReady || !options.draftReady) return { engine: "llama-server", requested, reason: "Splash's draft model is not installed on this computer yet, so coding is using llama-server. Install the coding model again from Settings to add it." };
  return { engine: "splash", requested, reason: null };
}

// ---- the memory estimate ------------------------------------------------------------

/** There is no `llama-fit-params` for Splash, so the governor's figure is an ESTIMATE, calibrated on the one real reading: the 27B UD-Q4_K_M with its draft ran at about 21 to 23 GB on the owner's Mac (2026-10-18, a 128 GB M5 Max). The weights and the draft are the bulk; the factor covers Splash's runtime buffers and its Neural Engine copy, and the per-token term its key and value cache (int8, a hybrid model with few global layers). Until a real run measures it on a 64 GB Mac, treat it as an estimate: after the post-load check the governor's reading of the whole process tree replaces it. */
export const SPLASH_OVERHEAD_FACTOR = 1.08;
export const SPLASH_KV_BYTES_PER_TOKEN = 8192;

export function splashFootprintEstimateBytes(input: { weightsBytes: number; draftBytes: number; contextTokens: number; kvBytesPerToken?: number }): number {
  return Math.ceil((input.weightsBytes + input.draftBytes) * SPLASH_OVERHEAD_FACTOR) + Math.max(0, input.contextTokens) * (input.kvBytesPerToken ?? SPLASH_KV_BYTES_PER_TOKEN);
}

/** CHAT-LANES-01 (2026-12-06): how many requests the chat engine runs at once, and the rule that keeps every lane's window whole.
 * Splash's `--max-context` is the limit of ONE request, and its KV cache is one pool shared by the lanes (`--max-concurrent-requests`,
 * default 4): measured on the Qwen4 35B (int8 KV, 11,040 bytes a token) a 38 GiB budget held a 1,064,960-token pool, so four lanes of
 * 262,144 tokens each fit. The window a lane gets is therefore a per-lane value and the pool the engine must hold is `lanes x window`:
 * adding a lane never shrinks anyone's window. */
export const SPLASH_DEFAULT_LANES = 4;
export const SPLASH_MAX_LANES = 8;
export const CHAT_LANES_SETTING = "stack.engines.chat.lanes";
/** The lane count a setting value asks for: a whole number from 1 to 8, anything else the default of 4. */
export function requestedLanes(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 0;
  return n >= 1 ? Math.min(n, SPLASH_MAX_LANES) : SPLASH_DEFAULT_LANES;
}

export interface SplashLanePlan {
  /** Requests the engine runs at once (`--max-concurrent-requests`). */
  lanes: number;
  /** The window of each lane in tokens (`--max-context`). */
  windowTokens: number;
  /** The KV pool the engine must hold: `lanes x windowTokens`. */
  poolTokens: number;
  /** The footprint the plan needs, by the same estimate admission uses. */
  needBytes: number;
  /** Plain words when the memory budget made the plan smaller than asked (lanes first, then the window), else null. */
  note: string | null;
}

/** The lane plan for the memory this role may use. When `lanes x window` does not fit `budgetBytes`, lanes come down first (never below one),
 * and only when one lane at the full window does not fit does the window come down, in whole 1,024-token steps and never below the floor. */
export function splashLanePlan(input: { lanes: number; windowTokens: number; weightsBytes: number; draftBytes: number; kvBytesPerToken?: number; budgetBytes: number | null; floorTokens?: number }): SplashLanePlan {
  const requested = Math.max(1, Math.min(SPLASH_MAX_LANES, Math.floor(input.lanes)));
  const need = (lanes: number, window: number) => splashFootprintEstimateBytes({ weightsBytes: input.weightsBytes, draftBytes: input.draftBytes, contextTokens: lanes * window, kvBytesPerToken: input.kvBytesPerToken });
  const make = (lanes: number, window: number, note: string | null): SplashLanePlan => ({ lanes, windowTokens: window, poolTokens: lanes * window, needBytes: need(lanes, window), note });
  const budget = input.budgetBytes;
  if (budget === null || need(requested, input.windowTokens) <= budget) return make(requested, input.windowTokens, null);
  let lanes = requested;
  while (lanes > 1 && need(lanes, input.windowTokens) > budget) lanes--;
  if (need(lanes, input.windowTokens) <= budget) return make(lanes, input.windowTokens, `Chat runs ${lanes} request${lanes === 1 ? "" : "s"} at once instead of ${requested}: ${requested} lanes of ${input.windowTokens.toLocaleString("en-US")} tokens do not fit this computer's memory, and every lane keeps its full window.`);
  const floor = Math.min(input.floorTokens ?? CHAT_WINDOW_FLOOR_TOKENS, input.windowTokens);
  const perToken = input.kvBytesPerToken ?? SPLASH_KV_BYTES_PER_TOKEN;
  const room = budget - Math.ceil((input.weightsBytes + input.draftBytes) * SPLASH_OVERHEAD_FACTOR);
  const fit = Math.max(floor, Math.floor(Math.max(0, room) / perToken / 1024) * 1024);
  const window = Math.min(input.windowTokens, fit);
  return make(1, window, `Chat runs one request at a time with a ${window.toLocaleString("en-US")}-token window: this computer's memory does not hold the ${input.windowTokens.toLocaleString("en-US")}-token window.`);
}

/** CHAT-FIT-WINDOW-01 (2026-12-06): what Splash measured on the Qwen3.6 35B chat engine (a 22 GiB `--max-memory` left room for 57,329 tokens):
 * everything that is not the KV cache costs about 0.96 times the weights and the draft, and a KV token costs 33,280 bytes (a 32-token page is
 * 1,064,960 bytes), four times the 8 KB the footprint estimate assumes. The estimate is kept for admission; this fit is only for a launch whose
 * memory cap is already fixed by the mode. */
export const SPLASH_NON_KV_FACTOR = 0.96;
export const SPLASH_MEASURED_KV_BYTES_PER_TOKEN = 33_280;
export const SPLASH_FIT_SAFETY = 0.8;
export const CHAT_WINDOW_FLOOR_TOKENS = 32_768;

/** The largest window (a whole number of 1,024 tokens, never above `requested`) a chat launch can ask for under `capBytes`, or null when even the floor does not fit. */
export function splashFitChatWindowTokens(input: { weightsBytes: number; draftBytes: number; capBytes: number; requestedTokens: number; floorTokens?: number }): number | null {
  const floor = input.floorTokens ?? CHAT_WINDOW_FLOOR_TOKENS;
  const room = input.capBytes - (input.weightsBytes + input.draftBytes) * SPLASH_NON_KV_FACTOR;
  const fit = Math.floor((Math.max(0, room) * SPLASH_FIT_SAFETY) / SPLASH_MEASURED_KV_BYTES_PER_TOKEN / 1024) * 1024;
  const tokens = Math.min(input.requestedTokens, fit);
  return tokens >= Math.min(floor, input.requestedTokens) ? tokens : null;
}

const GIB = 1_073_741_824;

/** SPLASH-MEM-01 (2026-11-12): the one definition of the chat engine's Metal budget. Splash keeps the state of every earlier
 * request (a conversation warm, a bench turn, a discarded speculative run) until its `--max-memory` budget is full, so the
 * budget IS the footprint it grows to: on the live hub the chat process reached 61.2 GB, byte for byte the budget it was given,
 * while the ledger held 35 GB for it and a 33 GB song could not start. The budget is therefore the model's own need (the larger
 * of the estimate and the measured footprint) plus the headroom setting, rounded up to a whole GiB, and nothing of the
 * governor's working margin (that margin is the room every other job plans on). The ledger admits chat for exactly this
 * number (`ledgerHeadroomBytes` on top of the estimate), so admission sees what the process will hold, and the memory
 * watchdog's ceiling is the same number times its factor. */
export function splashChatMemoryPlan(input: { estimateBytes: number; measuredBytes: number | null; headroomBytes: number }): { capBytes: number; ledgerHeadroomBytes: number } {
  const need = Math.max(input.estimateBytes, input.measuredBytes ?? 0) + Math.max(0, input.headroomBytes);
  const capBytes = Math.max(1, Math.ceil(need / GIB)) * GIB;
  return { capBytes, ledgerHeadroomBytes: Math.max(0, capBytes - input.estimateBytes) };
}

/** SPLASH-MEM-03 (2026-12-23): the ledger books the chat engine for what it may FILL, which is its launch cap, whether or not a peak was measured.
 * A model with a measured peak (Qwen4: 29 GB, measured after long replies) was booked at that peak with no headroom, while Splash was launched with a cap
 * of the lane plan plus 12 GiB and fills its cap with cached request states: on 2026-12-23 the process reached 50 GB after hours of coding use, 24 GB over
 * what the ledger held, and the machine ran short while the Stack believed it had room. The headroom is the cap less the peak the ledger already holds
 * (the measured peak when there is one, else the estimate), never negative. Peak plus this number is therefore never below the launch cap. */
export function splashChatLedgerHeadroomBytes(input: { estimateBytes: number; measuredBytes: number | null; headroomBytes: number; measuredPeakBytes: number | null }): number {
  const cap = splashChatMemoryPlan(input).capBytes;
  return Math.max(0, cap - (input.measuredPeakBytes ?? input.estimateBytes));
}

/** SPLASH-MEM-02 (2026-11-30): the coding engine fills memory the same way chat does. The hub's own resource history showed the coding process at 75 GB when it loaded and 83.5 GB half an hour later, still rising, while the ledger held the 74 GB estimate and the launch passed no `--max-memory`: about 9.5 GB was unaccounted and nothing bounded it. Coding now gets the same plan as chat, with headroom of 15% of its estimate (the measured growth was 13%). The launch cap and the ledger both read this one definition. */
export const SPLASH_CODING_HEADROOM_FRACTION = 0.15;
export function splashCodingMemoryPlan(input: { estimateBytes: number; measuredBytes: number | null }): { capBytes: number; ledgerHeadroomBytes: number } {
  return splashChatMemoryPlan({ estimateBytes: input.estimateBytes, measuredBytes: input.measuredBytes, headroomBytes: Math.ceil(Math.max(input.estimateBytes, input.measuredBytes ?? 0) * SPLASH_CODING_HEADROOM_FRACTION) });
}

// ---- the process environment ----------------------------------------------------------

/** The environment Splash starts with: the Stack's own folders for everything it writes, nothing that could send it online, nothing of the Stack's secrets. `HF_HUB_OFFLINE=1` is what the launcher's own `--offline` sets too; it is set here as well so the installer step cannot ask the Hub even if a flag were dropped. */
export function splashEnv(layout: { hubDir: string; homeDir: string; tmpDir: string }, inherited: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (key === "STACK_SECRETS_KEY" || key.startsWith("MAIPAI_SECRETS")) continue;
    // A token or an endpoint of the person's would be handed to a program that must not use the network; Python variables of the Stack's own run would change which code Splash imports.
    if (key === "HF_TOKEN" || key === "HUGGING_FACE_HUB_TOKEN" || key === "HF_ENDPOINT" || key === "SPLASH_API_KEY" || key.startsWith("PYTHON")) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: layout.homeDir,
    TMPDIR: layout.tmpDir,
    HF_HOME: layout.homeDir,
    HF_HUB_CACHE: layout.hubDir,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    HF_HUB_DISABLE_PROGRESS_BARS: "1",
    DO_NOT_TRACK: "1",
    PYTHONUNBUFFERED: "1",
  };
}
