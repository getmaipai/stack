// Turns the feature list and the pinned catalog into the solver's `SolverRole` ladders (docs/plans/fit-solver-2026-11-30.md, phase 3).
// A feature with a tier category (chat, voice, pictures, video, music) takes its ladder from rows/tierCandidates.json, sized by the
// recorded peak; a fixed-model feature (stt, vision, embeddings, wakeword) has one rung from the catalog pin's measured footprint.
// Quality has no catalog field yet (plan, open question 3): a candidate's quality is the best level it serves (reduced < standard <
// boost < max), then its peak, so a bigger model on the same level counts as better.
import type { RoleId } from "@/roles";
import type { SolverCandidate, SolverDevice, SolverRole } from "@/lib/fitSolver";
import { solve } from "@/lib/fitSolver";
import type { RunOn } from "@/lib/runOn";
import { TIER_CANDIDATES, tierCandidateLabel, type TierId } from "@/lib/tiers";
import { STACK_EMBED_MODEL, STACK_MODELS, STACK_STT_MODEL, STACK_VISION_MODEL, STACK_WAKEWORD_MODELS } from "@/lib/modelCatalog";
import type { CatalogModelLike } from "@/lib/modelStore";

export interface SolverFeature {
  id: string;
  label: string;
  role: RoleId;
  critical: boolean;
  priority: number;
  residency: "resident" | "onDemand";
  tierCategory?: string;
  fixed?: CatalogModelLike;
  cpuAllowed?: boolean;
  prefersCpu?: boolean;
}

/** Everything a chat assistant does except pictures is critical (plan, Inputs 2). Order here is the default-suite order. */
export const SOLVER_FEATURES: SolverFeature[] = [
  { id: "chat", label: "Chat", role: "chat", critical: true, priority: 10, residency: "resident", tierCategory: "chat" },
  { id: "stt", label: "Listening", role: "stt", critical: true, priority: 8, residency: "resident", fixed: STACK_STT_MODEL, cpuAllowed: true, prefersCpu: true },
  { id: "voice", label: "Voice", role: "tts", critical: true, priority: 7, residency: "resident", tierCategory: "voice", cpuAllowed: true },
  { id: "embeddings", label: "Memory search", role: "embed", critical: true, priority: 6, residency: "resident", fixed: STACK_EMBED_MODEL, cpuAllowed: true, prefersCpu: true },
  { id: "wakeword", label: "Wake word", role: "wakeword", critical: true, priority: 5, residency: "resident", fixed: STACK_WAKEWORD_MODELS[0]!, cpuAllowed: true, prefersCpu: true },
  { id: "vision", label: "Vision", role: "vision", critical: true, priority: 4, residency: "resident", fixed: STACK_VISION_MODEL },
  { id: "pictures", label: "Pictures", role: "image", critical: false, priority: 3, residency: "onDemand", tierCategory: "pictures" },
  { id: "video", label: "Video", role: "video", critical: false, priority: 2, residency: "onDemand", tierCategory: "video" },
  { id: "music", label: "Music", role: "music", critical: false, priority: 1, residency: "onDemand", tierCategory: "music" },
];

export const featureById = (id: string): SolverFeature | undefined => SOLVER_FEATURES.find((feature) => feature.id === id);

const TIER_RANK: Record<TierId, number> = { reduced: 0, standard: 1, boost: 2, max: 3 };
/** Padding applied to a catalog size that was never measured as a running process (the plan: "a pad until then"). */
const ESTIMATE_PAD = 1.25;

type Sized = { measured?: { footprintBytes?: number }; download?: { approx_bytes?: number } };
function fixedNeed(model: CatalogModelLike): number {
  const m = model as Sized;
  return m.measured?.footprintBytes ?? Math.round((m.download?.approx_bytes ?? 500_000_000) * ESTIMATE_PAD);
}
/** The model file's own size, when the catalog knows it: the rest of a candidate's need is context and buffers. */
function fileBytes(id: string): number | undefined {
  return (STACK_MODELS.find((model) => model.id === id) as Sized | undefined)?.download?.approx_bytes;
}

export function ladderFor(feature: SolverFeature): SolverCandidate[] {
  if (feature.fixed) return [{ id: feature.fixed.id, label: tierCandidateLabel(feature.fixed.id), needBytes: fixedNeed(feature.fixed), weightsBytes: fixedNeed(feature.fixed), fileBytes: fileBytes(feature.fixed.id), measured: (feature.fixed as Sized).measured?.footprintBytes !== undefined, quality: 1 }];
  return TIER_CANDIDATES.filter((candidate) => candidate.category === feature.tierCategory && !candidate.vetting && candidate.peaks.length > 0).map((candidate) => {
    const peak = Math.min(...candidate.peaks.map((entry) => entry.peakBytes));
    const rank = Math.max(...candidate.tiers.map((tier) => TIER_RANK[tier]));
    const file = fileBytes(candidate.id);
    return { id: candidate.id, label: tierCandidateLabel(candidate.id), needBytes: peak, weightsBytes: peak, ...(file !== undefined ? { fileBytes: file } : {}), measured: candidate.peaks.some((entry) => entry.status === "measured"), quality: rank + peak / 1e13 };
  });
}

export function buildSolverRoles(featureIds: string[], pins: Record<string, string> = {}, runOn: Record<string, RunOn> = {}, ack: string[] = []): SolverRole[] {
  const roles: SolverRole[] = [];
  for (const id of featureIds) {
    const feature = featureById(id);
    if (!feature) continue;
    const candidates = ladderFor(feature);
    roles.push({ label: feature.label, role: feature.role, critical: feature.critical, priority: feature.priority, residency: feature.residency, candidates, cpuAllowed: feature.cpuAllowed, prefersCpu: feature.prefersCpu, pin: pins[id], runOn: runOn[id] ?? "auto", runOnAck: ack.includes(id) });
  }
  return roles;
}

/** The preset the screen opens with: critical features in priority order while the guaranteed solve still fits at the floor. Pictures are never in it. */
export function defaultSuite(devices: SolverDevice[]): string[] {
  const internal = devices.filter((device) => device.kind !== "external");
  const chosen: string[] = [];
  for (const feature of SOLVER_FEATURES.filter((entry) => entry.critical)) {
    if (solve(internal, buildSolverRoles([...chosen, feature.id]), false).ok) chosen.push(feature.id);
  }
  return chosen;
}
