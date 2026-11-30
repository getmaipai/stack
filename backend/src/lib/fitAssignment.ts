// Which graphics card (or the processor) each role's engine process is pinned to, as the fit solver decided (phase 4).
// Held in memory: the applied plan is stored, and the watcher rebuilds this at start and on every device change.
// An engine with no assignment is launched exactly as before.
import type { RoleId } from "@/roles";

export type Assignment = { kind: "gpu"; uuid: string } | { kind: "cpu" };
const assigned = new Map<RoleId, Assignment>();

export function setAssignments(next: Map<RoleId, Assignment>): void { assigned.clear(); for (const [role, value] of next) assigned.set(role, value); }
export function assignmentOf(role: RoleId): Assignment | null { return assigned.get(role) ?? null; }
export function __resetAssignmentsForTests(): void { assigned.clear(); }

/** Environment that makes an engine see only its card (by driver identity, which survives another card being unplugged) or none. */
export function assignmentEnv(role: RoleId): Record<string, string> {
  const a = assigned.get(role);
  if (!a) return {};
  return a.kind === "gpu" ? { CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: a.uuid } : { CUDA_VISIBLE_DEVICES: "" };
}
