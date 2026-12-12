// MODES-STACK-02: the runtime wiring for the per-feature mode records. The
// switch is the real Home mode swap: chat and coding share it, so going to Max
// runs the Home mode transaction and waits for it to settle instead of trusting
// the moment the command was sent. The tick releases a Max nobody touched.
import { existsSync, readFileSync, renameSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { configureFeatureModes, restoreFeaturePins, tickFeatureModes, type PinStore } from "@/lib/featureModes";
import { codingFeature, refreshCoding } from "@/lib/codingTier";
import { buildPinCheck } from "@/lib/featurePinCheck";
import { fitsEverForTier, reducedRoomBytes, tierRoomBytes } from "@/lib/governor";
import { controlReducedChat } from "@/lib/reducedChatLease";
import { currentMachineTier } from "@/lib/supervisor";
import { resolveTier, type TierId } from "@/lib/tiers";
import { dataDir } from "@/lib/paths";

const TICK_MS = 30_000;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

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
    if (feature === "coding") return null; // its levels hold what can be spared, never a model's peak (lib/codingTier.ts)
    const profile = currentMachineTier();
    if (!profile) return null;
    const room = tierRoomBytes(level === "max" ? "max" : "resident");
    return resolveTier({ category: feature, tier: level as TierId, profile, roomBytes: room, reducedFreedBytes: level === "max" ? reducedRoomBytes() : 0 })?.peakBytes ?? null;
  },
  fitsEver: (feature, level, peakBytes) => fitsEverForTier({ id: `pin-${feature}-${level}`, kind: "generator", requestedBytes: peakBytes, tier: level as "standard" | "boost" | "max" }).fits,
  swap: () => null,
});

/** Starts the feature mode records: the shared coding swap behind chat and
 * coding, plus the release tick. Returns the stop function for shutdown. */
export function startFeatureModes(): () => void {
  configureFeatureModes({
    now: Date.now,
    switchers: { coding: codingFeature.max },
    reducers: { chat: reduceChat },
    boosters: { coding: codingFeature.boost },
    checkPin: pinCheck,
    store: pinStore,
    realMode: (feature) => (feature === "coding" ? null : "normal"),
  });
  // Saved pins go back on after a restart (a pin is held until it is undone, not until the Stack restarts).
  void restoreFeaturePins();
  const timer = setInterval(() => { void tickFeatureModes(); void refreshCoding(); }, TICK_MS);
  timer.unref?.();
  return () => { clearInterval(timer); };
}
