// Plain words for the per-feature modes list on the Modes screen.
export interface FeatureModeRecord {
  feature: string; modes: ("normal" | "max")[]; mode: "normal" | "max"; target: "normal" | "max";
  state: "stable" | "switching" | "failed"; held_by: string; since: number; grace_ms: number;
  releases_at: number | null; pinned: boolean; reason: string | null; max_available: boolean; max_unavailable_reason: string | null;
}
const NAMES: Record<string, string> = { chat: "Chat", coding: "Coding", picture: "Pictures", image: "Image tools", music: "Music" };
export const featureName = (feature: string) => NAMES[feature] ?? feature;
export const featureBusy = (r: FeatureModeRecord) => r.state === "switching";
export function featureLine(r: FeatureModeRecord, now: number): string {
  if (r.state === "switching") return `Switching to ${r.target === "max" ? "Max" : "Normal"}. This takes a few minutes.`;
  if (r.state === "failed") return r.reason ?? "The last switch did not finish. Try again.";
  if (r.mode === "normal") return r.max_available ? "Normal. Max is available." : (r.max_unavailable_reason ?? "Normal. Max is not available.");
  const who = r.held_by === "operator" ? "the operator" : r.held_by === "none" || r.held_by === "unknown" ? "someone" : "a person on this home";
  if (r.pinned) return `Max, kept up by ${who}. It still ends after a long quiet spell.`;
  if (r.releases_at === null) return `Max, held by ${who}. Work is in progress, so the timer waits.`;
  const mins = Math.max(0, Math.round((r.releases_at - now) / 60000));
  return `Max, held by ${who}. Returns to Normal in about ${mins} min if unused.`;
}
