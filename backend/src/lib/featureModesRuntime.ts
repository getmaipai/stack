// MODES-STACK-02: the runtime wiring for the per-feature mode records. The
// switch is the real Home mode swap: chat and coding share it, so going to Max
// runs the Home mode transaction and waits for it to settle instead of trusting
// the moment the command was sent. The tick releases a Max nobody touched.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configureFeatureModes, restoreFeaturePins, tickFeatureModes, type MaxSwitch, type PinStore } from "@/lib/featureModes";
import { buildPinCheck } from "@/lib/featurePinCheck";
import { fitsEverForTier, reducedRoomBytes, tierRoomBytes } from "@/lib/governor";
import { controlReducedChat } from "@/lib/reducedChatLease";
import { currentMachineTier } from "@/lib/supervisor";
import { resolveTier, type TierId } from "@/lib/tiers";
import { dataDir } from "@/lib/paths";
import { homeModeView, switchHomeMode, type HomeMode } from "@/lib/homeMode";

const POLL_MS = 500, MAX_WAIT_MS = 10 * 60_000, TICK_MS = 30_000;
const SWITCH_FAILED = "The Stack could not switch modes.";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleep = () => new Promise<void>((resolve) => { setTimeout(resolve, POLL_MS); });

/** Runs the Home mode transaction and waits for it to settle. A transaction
 * still running (a switch Home asked for itself) is waited for too; a failed
 * one answers with its own reason. */
async function moveTo(next: HomeMode): Promise<void> {
  try {
    await switchHomeMode(next);
  } catch (err) {
    // Already running that mode is the outcome we asked for, not a failure.
    if (homeModeView().mode !== next) throw new Error(message(err) || SWITCH_FAILED);
  }
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    const view = homeModeView();
    if (view.state === "failed") throw new Error(view.reason ?? SWITCH_FAILED);
    if (view.state === "stable") return;
    if (Date.now() >= deadline) throw new Error(view.reason ?? SWITCH_FAILED);
    await sleep();
  }
}

/** Reduced chat held by a pin: kept until the pin is released, never dropped by the lease timer. A chat that cannot change size right now is a failure the page shows. */
const reduceChat = {
  apply: async () => {
    const result = await controlReducedChat(true, "pin");
    if (result.status !== 200) throw new Error("waiting" in result.body ? "Chat is busy with a turn. Try again in a moment." : result.body.reason);
  },
  clear: async () => { await controlReducedChat(false, "pin"); },
};

/** Pins live in one small file so a restart puts them back. */
const PINS_FILE = "feature-pins.json";
const pinStore: PinStore = {
  load: () => {
    const file = join(dataDir, PINS_FILE);
    if (!existsSync(file)) return {};
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
  },
  save: (pins) => {
    const file = join(dataDir, PINS_FILE);
    writeFileSync(`${file}.tmp`, JSON.stringify(pins));
    renameSync(`${file}.tmp`, file);
  },
};

/** The tiering system's numbers, read live: the tier candidates' peaks for this computer, the governor's caps, and the Max swap's memory plan. */
const pinCheck = buildPinCheck({
  levelPeak: (feature, level) => {
    const profile = currentMachineTier();
    if (!profile) return null;
    const room = tierRoomBytes(level === "max" ? "max" : "resident");
    return resolveTier({ category: feature, tier: level as TierId, profile, roomBytes: room, reducedFreedBytes: level === "max" ? reducedRoomBytes() : 0 })?.peakBytes ?? null;
  },
  fitsEver: (feature, level, peakBytes) => fitsEverForTier({ id: `pin-${feature}-${level}`, kind: "generator", requestedBytes: peakBytes, tier: level as "standard" | "boost" | "max" }).fits,
  swap: () => { const view = homeModeView(); return view.memory ? { planBytes: view.memory.plan_bytes, budgetBytes: view.memory.budget_bytes, fits: view.available || view.memory.plan_bytes <= view.memory.budget_bytes } : null; },
});

/** Starts the feature mode records: the shared coding swap behind chat and
 * coding, plus the release tick. Returns the stop function for shutdown. */
export function startFeatureModes(): () => void {
  const swap: MaxSwitch = { toMax: () => moveTo("coding"), toNormal: () => moveTo("normal") };
  configureFeatureModes({
    now: Date.now,
    switchers: { chat: swap, coding: swap },
    reducers: { chat: reduceChat },
    checkPin: pinCheck,
    store: pinStore,
    realMode: () => (homeModeView().mode === "coding" ? "max" : "normal"),
  });
  // Saved pins go back on after a restart (a pin is held until it is undone, not until the Stack restarts).
  void restoreFeaturePins();
  const timer = setInterval(() => { void tickFeatureModes(); }, TICK_MS);
  timer.unref?.();
  return () => { clearInterval(timer); };
}
