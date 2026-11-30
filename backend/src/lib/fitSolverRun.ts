// One call that answers "what runs where on this computer": probe, build ladders, solve twice, shape the answer.
// The preview and apply routes and the hot-plug watcher all use it, so they cannot disagree.
import { planFit, type FitPlan, type SolveResult, type SolverDevice } from "@/lib/fitSolver";
import { detectHardware, type HardwareInfo } from "@/lib/hardware";
import { probeCards, solverDevices, type GpuCard } from "@/lib/gpuProbe";
import { buildSolverRoles, defaultSuite, featureById, SOLVER_FEATURES } from "@/lib/fitRoles";

export interface FitRequest { features?: string[]; pins?: Record<string, string> }

export interface PlanView {
  ok: boolean;
  placements: { feature: string; role: string; model: string; label: string; device_id: string; bytes: number; state: "resident" | "onDemand" }[];
  unavailable: { feature: string; reason: string }[];
  shortfalls: { feature: string; needed_bytes: number; best_free_bytes: number; reason: string }[];
  devices: { id: string; name: string; kind: "internal" | "external" | "cpu"; usable_bytes: number; reserve_bytes: number; free_bytes: number; segments: { feature: string; label: string; bytes: number; weights_bytes: number | null; measured: boolean; state: "resident" | "onDemand" }[] }[];
  totals: { usable_bytes: number; used_bytes: number; reserved_bytes: number; free_bytes: number };
}
export interface FitView { features: string[]; guaranteed: PlanView; full: PlanView; reasons: string[]; devices_seen: { id: string; name: string; kind: string; volatile: boolean }[] }

const featureOfRole = (role: string): string => SOLVER_FEATURES.find((feature) => feature.role === role)?.id ?? role;

function view(result: SolveResult): PlanView {
  const devices = result.devices.map((device) => ({
    id: device.id, name: device.name, kind: device.kind, usable_bytes: device.usableBytes, reserve_bytes: device.reserveBytes, free_bytes: device.freeBytes,
    segments: device.segments.map((segment) => ({ feature: featureOfRole(segment.role), label: segment.label, bytes: segment.bytes, weights_bytes: segment.fileBytes ?? null, measured: segment.measured ?? false, state: segment.state })),
  }));
  const used = result.devices.reduce((sum, device) => sum + device.residentBytes, 0);
  const reserved = result.devices.reduce((sum, device) => sum + device.reserveBytes, 0);
  const usable = result.devices.reduce((sum, device) => sum + device.usableBytes, 0);
  return {
    ok: result.ok,
    placements: result.placements.map((p) => ({ feature: featureOfRole(p.role), role: p.role, model: p.candidateId, label: p.label, device_id: p.deviceId, bytes: p.needBytes, state: p.state })),
    unavailable: result.unavailable.map((u) => ({ feature: featureOfRole(u.role), reason: u.reason })),
    shortfalls: result.shortfalls.map((s) => ({ feature: featureOfRole(s.role), needed_bytes: s.neededBytes, best_free_bytes: s.bestFreeBytes, reason: s.reason })),
    devices, totals: { usable_bytes: usable, used_bytes: used, reserved_bytes: reserved, free_bytes: usable - used - reserved },
  };
}

/** Pure part, for tests: devices and a request in, the view out. */
export function planView(devices: SolverDevice[], request: FitRequest): FitView {
  const features = (request.features ?? defaultSuite(devices)).filter((id) => featureById(id));
  const plan: FitPlan = planFit(devices, buildSolverRoles(features, request.pins));
  // Reasons speak in role ids; say the feature names a person sees.
  return { features, guaranteed: view(plan.guaranteed), full: view(plan.full), reasons: plan.reasons, devices_seen: devices.map((d) => ({ id: d.id, name: d.name, kind: d.kind, volatile: d.kind === "external" })) };
}

export async function currentDevices(hw?: HardwareInfo, cards?: GpuCard[]): Promise<SolverDevice[]> {
  return solverDevices(hw ?? await detectHardware(), cards ?? await probeCards());
}

export async function planForThisComputer(request: FitRequest): Promise<FitView> {
  return planView(await currentDevices(), request);
}
