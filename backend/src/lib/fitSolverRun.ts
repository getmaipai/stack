// One call that answers "what runs where on this computer": probe, build ladders, solve twice, shape the answer.
// The preview and apply routes and the hot-plug watcher all use it, so they cannot disagree.
import { planFit, type FitPlan, type SolveResult, type SolverDevice } from "@/lib/fitSolver";
import { detectHardware, type HardwareInfo } from "@/lib/hardware";
import { probeCards, solverDevices, type GpuCard } from "@/lib/gpuProbe";
import { buildSolverRoles, defaultSuite, featureById, SOLVER_FEATURES } from "@/lib/fitRoles";

import { runOnAcknowledged, runOnOf, type RunOn } from "@/lib/runOn";

/** `run_on` is what to try (feature id to choice); omitted means the stored choices. `acknowledge_unplug_risk` lists the features whose person accepted that an external pin stops on unplug; omitted means the stored acknowledgements. */
export interface FitRequest { features?: string[]; pins?: Record<string, string>; run_on?: Record<string, RunOn>; acknowledge_unplug_risk?: string[] }

export interface RunOnView {
  feature: string; role: string; label: string;
  value: RunOn;
  /** The choices that make sense on this computer, each with its plain label. Automatic is always first. */
  options: { value: RunOn; label: string }[];
  /** Set when the choice could not be kept: where the feature runs instead (null: it does not run), and why in plain words. */
  unmet: { got_device_id: string | null; reason: string } | null;
  acknowledged: boolean;
  /** True for a critical feature: an external pin would break the unplug guarantee and needs the person's acknowledgement. */
  critical: boolean;
}

export interface PlanView {
  ok: boolean;
  placements: { feature: string; role: string; model: string; label: string; device_id: string; bytes: number; state: "resident" | "onDemand"; run_on: string }[];
  unavailable: { feature: string; reason: string }[];
  shortfalls: { feature: string; needed_bytes: number; best_free_bytes: number; reason: string }[];
  devices: { id: string; name: string; kind: "internal" | "external" | "cpu"; usable_bytes: number; reserve_bytes: number; free_bytes: number; segments: { feature: string; label: string; bytes: number; weights_bytes: number | null; measured: boolean; state: "resident" | "onDemand" }[] }[];
  totals: { usable_bytes: number; used_bytes: number; reserved_bytes: number; free_bytes: number };
}
export interface FitView { run_on: RunOnView[]; features: string[]; guaranteed: PlanView; full: PlanView; reasons: string[]; devices_seen: { id: string; name: string; kind: string; volatile: boolean }[] }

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
    placements: result.placements.map((p) => ({ feature: featureOfRole(p.role), role: p.role, model: p.candidateId, label: p.label, device_id: p.deviceId, bytes: p.needBytes, state: p.state, run_on: p.runOn })),
    unavailable: result.unavailable.map((u) => ({ feature: featureOfRole(u.role), reason: u.reason })),
    shortfalls: result.shortfalls.map((s) => ({ feature: featureOfRole(s.role), needed_bytes: s.neededBytes, best_free_bytes: s.bestFreeBytes, reason: s.reason })),
    devices, totals: { usable_bytes: usable, used_bytes: used, reserved_bytes: reserved, free_bytes: usable - used - reserved },
  };
}

function deviceLabel(device: SolverDevice): string { return device.kind === "cpu" ? "Processor" : `${device.kind === "external" ? "External" : "Internal"} GPU (${device.name})`; }

/** Every feature's Run on state: the value, what to offer on this computer, and why a choice was not kept. */
function runOnViews(devices: SolverDevice[], features: string[], runOn: Record<string, RunOn>, ack: string[], plan: FitPlan): RunOnView[] {
  const kinds = (kind: SolverDevice["kind"]) => devices.filter((device) => device.kind === kind);
  return SOLVER_FEATURES.map((feature) => {
    const options: RunOnView["options"] = [{ value: "auto", label: "Automatic" }];
    const internal = kinds("internal"), external = kinds("external");
    if (internal.length) options.push({ value: "internal", label: internal.length === 1 ? deviceLabel(internal[0]!) : "Internal GPU" });
    if (external.length) options.push({ value: "external", label: external.length === 1 ? deviceLabel(external[0]!) : "External GPU" });
    if (feature.cpuAllowed) options.push({ value: "cpu", label: "Processor" });
    const unmet = plan.full.runOnUnmet.find((entry) => entry.role === feature.role);
    return { feature: feature.id, role: feature.role, label: feature.label, value: runOn[feature.id] ?? "auto", options, unmet: unmet ? { got_device_id: unmet.gotDeviceId, reason: unmet.reason } : null, acknowledged: ack.includes(feature.id), critical: feature.critical };
  }).filter((entry) => features.includes(entry.feature) || entry.value !== "auto");
}

/** Pure part, for tests: devices and a request in, the view out. */
export function planView(devices: SolverDevice[], request: FitRequest): FitView {
  const features = (request.features ?? defaultSuite(devices)).filter((id) => featureById(id));
  const runOn = Object.fromEntries(SOLVER_FEATURES.map((feature) => [feature.id, request.run_on?.[feature.id] ?? runOnOf(feature.role)] as const));
  const ack = request.acknowledge_unplug_risk ?? SOLVER_FEATURES.filter((feature) => runOnAcknowledged(feature.role)).map((feature) => feature.id);
  const plan: FitPlan = planFit(devices, buildSolverRoles(features, request.pins, runOn, ack));
  // Reasons speak in role ids; say the feature names a person sees.
  return { run_on: runOnViews(devices, features, runOn, ack, plan), features, guaranteed: view(plan.guaranteed), full: view(plan.full), reasons: plan.reasons, devices_seen: devices.map((d) => ({ id: d.id, name: d.name, kind: d.kind, volatile: d.kind === "external" })) };
}

export async function currentDevices(hw?: HardwareInfo, cards?: GpuCard[]): Promise<SolverDevice[]> {
  return solverDevices(hw ?? await detectHardware(), cards ?? await probeCards());
}

export async function planForThisComputer(request: FitRequest): Promise<FitView> {
  return planView(await currentDevices(), request);
}
