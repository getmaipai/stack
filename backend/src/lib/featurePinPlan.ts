// PIN-SAFETY-01: the check a pin must pass before it is saved. A pin keeps a feature at a level until it is undone, so the automation
// (the tiering system: the governor's rooms and caps, the Reduced holders) has to say up front whether the machine can hold it. This file
// is the decision only, with every number passed in, so it is testable without a machine. featureModesRuntime.ts feeds it the real ones.
//
// What it refuses, each with a sentence that says what is wrong and what to do:
//   - a level this computer can never hold (no model for it, or a peak over the level's cap);
//   - a level that cannot run beside a pin that already holds the machine (chat or coding in Max): the pinned feature's jobs would wait forever.
// What it never refuses: Standard and Reduced. Both only free room, so pinning every feature to Reduced always fits.
// Queue fairness is not decided here: two features both pinned to Max run their jobs one after another through the queue and the governor.

export interface PinView { feature: string; level: string }
export interface PinPlanInput {
  feature: string;
  level: string;
  /** The pins already saved on other features. */
  others: PinView[];
  /** Plain name of a feature for the sentence ("Video"). */
  name: (feature: string) => string;
  /** The memory a feature's level needs while it runs, or null when no model is catalogued for it on this computer. */
  peakBytes: (feature: string, level: string) => number | null;
  /** True when that peak can ever fit the level's cap on this computer (the governor's `fitsEverForTier`). */
  fitsEver: (feature: string, level: string) => boolean;
  /** Features that take the whole machine when pinned to Max (chat and coding share one swap). */
  holders: string[];
  /** Memory left for everything else while a holder runs in Max, or null while none is pinned or the figure is unknown. */
  roomBesideHolder: (holder: string) => number | null;
}

const GB = 1_073_741_824;
const gb = (bytes: number) => `${Math.max(1, Math.round(bytes / GB))} GB`;
const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A sentence naming why the pin cannot be saved, or null when it can. */
export function pinRefusal(input: PinPlanInput): string | null {
  const { feature, level, others, name } = input;
  if (level === "standard" || level === "reduced") return null;
  const mine = input.peakBytes(feature, level);
  if (mine === null) return `${name(feature)} has no ${level} model on this computer, so it cannot be pinned to ${cap(level)}. Pin it to Standard.`;
  if (!input.fitsEver(feature, level)) return `${name(feature)} at ${cap(level)} needs about ${gb(mine)}, and this computer can never hold it. Pin it to a lower level.`;
  const isHolder = input.holders.includes(feature) && level === "max";
  // Another pin already holds the machine: this feature's level must fit in what is left.
  for (const other of others) {
    if (other.feature === feature || !input.holders.includes(other.feature) || other.level !== "max") continue;
    if (input.holders.includes(feature)) return `${name(other.feature)} is pinned to Max and holds the machine, so ${name(feature)} cannot also be pinned to ${cap(level)}. Release ${name(other.feature)} first.`;
    const room = input.roomBesideHolder(other.feature);
    if (room !== null && mine > room) return `${name(other.feature)} is pinned to Max and leaves about ${gb(room)}, but ${name(feature)} at ${cap(level)} needs about ${gb(mine)}. Release ${name(other.feature)} first, or pin ${name(feature)} lower.`;
  }
  // This pin would hold the machine: every other pinned level has to fit in what it leaves.
  if (isHolder) {
    const room = input.roomBesideHolder(feature);
    if (room !== null) {
      for (const other of others) {
        if (other.feature === feature || other.level === "standard" || other.level === "reduced") continue;
        const needs = input.peakBytes(other.feature, other.level);
        if (needs !== null && needs > room) return `${name(other.feature)} is pinned to ${cap(other.level)} and needs about ${gb(needs)}, but Max for ${name(feature)} leaves about ${gb(room)}. Release ${name(other.feature)} first, or pin it lower.`;
      }
    }
  }
  return null;
}
