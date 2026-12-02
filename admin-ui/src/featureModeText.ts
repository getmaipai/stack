// Plain words for the per-feature levels list on the Modes screen.
export type Level = "reduced" | "standard" | "boost" | "max";
export interface FeatureModeRecord {
  feature: string; modes: ("normal" | "max")[]; mode: "normal" | "max"; target: "normal" | "max";
  state: "stable" | "switching" | "failed"; held_by: string; since: number; grace_ms: number;
  releases_at: number | null; pinned: boolean; pin: { level: Level; set_by: string; since: number } | null;
  level: Level; levels: Level[]; enforced: boolean; enforced_note: string | null;
  reason: string | null; max_available: boolean; max_unavailable_reason: string | null;
}
const NAMES: Record<string, string> = { chat: "Chat", coding: "Coding", pictures: "Pictures", video: "Video", image: "Image tools", music: "Music" };
export const featureName = (feature: string) => NAMES[feature] ?? feature;
export const levelName = (level: Level) => level.charAt(0).toUpperCase() + level.slice(1);
export const featureBusy = (r: FeatureModeRecord) => r.state === "switching";
const holder = (who: string) => (who === "operator" ? "the operator" : who === "none" || who === "unknown" ? "someone" : "a person on this home");
export function featureLine(r: FeatureModeRecord, now: number): string {
  if (r.state === "switching") return `Switching to ${levelName(r.target === "max" ? "max" : "standard")}. This takes a few minutes.`;
  if (r.state === "failed") return r.reason ?? "The last switch did not finish. Try again.";
  if (r.pin) {
    const base = `Pinned to ${levelName(r.pin.level)} by ${holder(r.pin.set_by)}. It stays until you release it.`;
    return r.enforced_note ? `${base} ${r.enforced_note}` : base;
  }
  if (r.mode === "max") {
    if (r.releases_at === null) return `Automatic Max, held by ${holder(r.held_by)}. Work is in progress, so the timer waits.`;
    const mins = Math.max(0, Math.round((r.releases_at - now) / 60000));
    return `Automatic Max, held by ${holder(r.held_by)}. Returns to Standard in about ${mins} min if unused.`;
  }
  return r.levels.length > 1 ? "Automatic. Standard unless something needs more." : "Standard only. This feature has no other level to pin yet.";
}
