// PIN-SAFETY-01: feeds the pin check the numbers the tiering system already keeps: the governor's rooms and caps, the tier candidates' peaks,
// and the coding swap's memory plan. Nothing here decides anything; featurePinPlan.ts does. The numbers are injected so a test needs no machine.
import { pinRefusal } from "@/lib/featurePinPlan";
import type { Feature, Level } from "@/lib/featureModes";

export interface PinCheckDeps {
  /** Peak memory of the model a level resolves to for a feature on this computer, or null when none is catalogued. Not asked for the Max swap. */
  levelPeak(feature: Feature, level: Level): number | null;
  /** The governor's `fitsEverForTier` for that peak. */
  fitsEver(feature: Feature, level: Level, peakBytes: number): boolean;
  /** The Max swap's memory: what it needs, what the machine budget is, and whether it can run at all. Null while unknown. */
  swap(): { planBytes: number; budgetBytes: number; fits: boolean } | null;
}

const NAMES: Record<string, string> = { chat: "Chat", coding: "Coding", pictures: "Pictures", video: "Video", image: "Image tools", music: "Music" };
const HOLDERS: Feature[] = ["chat", "coding"];

export function buildPinCheck(deps: PinCheckDeps) {
  const isSwap = (feature: string, level: string) => HOLDERS.includes(feature as Feature) && level === "max";
  const peakBytes = (feature: string, level: string): number | null => {
    if (isSwap(feature, level)) return deps.swap()?.planBytes ?? null;
    return deps.levelPeak(feature as Feature, level as Level);
  };
  return (feature: Feature, level: Level, others: Array<{ feature: Feature; level: Level }>): string | null => pinRefusal({
    feature, level, others, name: (f) => NAMES[f] ?? f, peakBytes,
    fitsEver: (f, l) => {
      if (isSwap(f, l)) return deps.swap()?.fits ?? true;
      const peak = deps.levelPeak(f as Feature, l as Level);
      return peak === null ? false : deps.fitsEver(f as Feature, l as Level, peak);
    },
    holders: HOLDERS,
    roomBesideHolder: () => { const swap = deps.swap(); return swap ? Math.max(0, swap.budgetBytes - swap.planBytes) : null; },
  });
}
