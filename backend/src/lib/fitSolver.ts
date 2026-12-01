// The fit solver (docs/plans/fit-solver-2026-11-30.md): given the memory devices a computer has and the
// features a person ticked, it picks one model per feature and one device per model. Pure: no probing, no
// files, no clock. The caller turns hardware and the model catalog into `SolverDevice` and `SolverRole`.
//
// Rules, in the order they bite:
//  1. One model sits on one device. A model is never split across devices.
//  2. Critical roles use internal devices and the processor only, so they survive an external card being unplugged.
//  3. Optional roles prefer external devices; on an internal one they must fit after every critical floor.
//  4. Resident roles add up on their device. On-demand roles share one reserved block, the largest of them.
//  5. Every role starts on its smallest model, then the best quality-per-byte upgrade that still fits is taken
//     until none fits (critical roles first).
import type { RoleId } from "@/roles";
import type { RunOn } from "@/lib/runOn";

const GIB = 1_073_741_824;

export type DeviceKind = "internal" | "external" | "cpu";

export interface SolverDevice {
  id: string;
  name: string;
  kind: DeviceKind;
  /** Bytes a model may use here: total, less the display and system reserve and the safety margin. */
  usableBytes: number;
  /** Memory bandwidth, bytes per second. When present it rejects a model that would answer below the role's speed floor. */
  bandwidthBytesPerSec?: number;
}

export interface SolverCandidate {
  id: string;
  label: string;
  /** True when `needBytes` is a measured running peak, false when it is an estimate. */
  measured?: boolean;
  /** Whole-process footprint at the chosen context: weights plus KV cache plus buffers. Measured when known. */
  needBytes: number;
  /** Weights alone, for the speed check. */
  weightsBytes?: number;
  /** The model file's own size, for display: what remains of `needBytes` is context and buffers. */
  fileBytes?: number;
  /** Higher is better. Only the order and the gaps matter. */
  quality: number;
}

export interface SolverRole {
  role: RoleId;
  /** Critical: everything a chat assistant does except pictures. Must fit without the external devices. */
  critical: boolean;
  /** Higher wins ties and memory. */
  priority: number;
  residency: "resident" | "onDemand";
  candidates: SolverCandidate[];
  /** The role may run on the processor and system memory. */
  cpuAllowed?: boolean;
  /** Try the processor before any graphics card (small speech and search models). */
  prefersCpu?: boolean;
  /** The name a person sees for the feature, used in the reason lines. */
  label?: string;
  /** Tokens per second the role must reach. Needs bandwidth on the device and weights on the model to apply. */
  speedFloorTps?: number;
  /** A model the person chose by hand: the ladder shrinks to this one model. */
  pin?: string;
  /** Where the person said this feature must run (docs/plans/run-on-pin-2026-12-01.md). Absent or `auto` leaves the choice to the solver. */
  runOn?: RunOn;
  /** The person accepted that a critical feature pinned to an external card stops when it is unplugged. */
  runOnAck?: boolean;
}

export interface Placement {
  role: RoleId;
  candidateId: string;
  label: string;
  deviceId: string;
  needBytes: number;
  state: "resident" | "onDemand";
  /** What the person asked for; `auto` when nothing was. A pin that could not be met is reported in `runOnUnmet`. */
  runOn: RunOn;
}

/** A "Run on" choice the solver could not keep. `gotDeviceId` is where the feature runs instead, null when it does not run. */
export interface RunOnUnmet {
  role: RoleId;
  requested: RunOn;
  gotDeviceId: string | null;
  reason: string;
}

export interface DeviceUse {
  id: string;
  name: string;
  kind: DeviceKind;
  usableBytes: number;
  residentBytes: number;
  /** The shared block held for on-demand roles. */
  reserveBytes: number;
  freeBytes: number;
  segments: { role: RoleId; label: string; bytes: number; fileBytes?: number; measured?: boolean; state: "resident" | "onDemand" }[];
}

export interface Shortfall {
  role: RoleId;
  /** The smallest model's need. */
  neededBytes: number;
  /** The most free room any allowed device had. */
  bestFreeBytes: number;
  reason: string;
}

export interface SolveResult {
  /** False when a critical role has no place even on its smallest model. */
  ok: boolean;
  placements: Placement[];
  unavailable: { role: RoleId; reason: string }[];
  shortfalls: Shortfall[];
  devices: DeviceUse[];
  runOnUnmet: RunOnUnmet[];
}

export interface FitPlan {
  /** What keeps running with every external device unplugged. */
  guaranteed: SolveResult;
  /** What runs with everything attached. */
  full: SolveResult;
  /** Plain sentences saying why a model is smaller than it could be, or needs an external device. */
  reasons: string[];
}

/** Usable bytes of a card: total less the system reserve (display, driver) and the per-device safety margin. */
export function deviceBudget(totalBytes: number, reserveBytes: number, marginBytes: number = GIB): number {
  return Math.max(0, totalBytes - reserveBytes - marginBytes);
}

interface Slot {
  role: SolverRole;
  ladder: SolverCandidate[];
  rung: number;
  deviceId: string | null;
  /** The "Run on" choice still in force for this slot; reset to `auto` when it could not be met. */
  runOn: RunOn;
}

const gb = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GB`;

function ladderOf(role: SolverRole): SolverCandidate[] {
  if (role.pin) {
    const pinned = role.candidates.find((candidate) => candidate.id === role.pin);
    if (pinned) return [pinned];
  }
  return [...role.candidates].sort((a, b) => a.quality - b.quality || a.needBytes - b.needBytes);
}

function loadOf(device: SolverDevice, slots: Slot[]): number {
  let resident = 0;
  let reserve = 0;
  for (const slot of slots) {
    if (slot.deviceId !== device.id) continue;
    const need = slot.ladder[slot.rung]!.needBytes;
    if (slot.role.residency === "resident") resident += need;
    else reserve = Math.max(reserve, need);
  }
  return resident + reserve;
}

/** Whether this model may run on this device: processor only when the role allows it, external only for optional roles in a full solve, and fast enough. */
/** Whether a "Run on" choice allows this device. */
export function runOnAllows(runOn: RunOn, device: SolverDevice): boolean {
  if (runOn === "auto") return true;
  if (runOn.startsWith("device:")) return device.id === runOn.slice(7);
  return device.kind === runOn;
}

function allowed(role: SolverRole, candidate: SolverCandidate, device: SolverDevice, externalOk: boolean, runOn: RunOn = "auto"): boolean {
  if (!runOnAllows(runOn, device)) return false;
  if (device.kind === "cpu" && !role.cpuAllowed) return false;
  // A critical feature stays off external cards, unless the person asked for one and accepted that it stops on unplug.
  const criticalExternalOk = role.critical && role.runOnAck === true && runOn !== "auto";
  if (device.kind === "external" && ((role.critical && !criticalExternalOk) || !externalOk)) return false;
  if (role.speedFloorTps && device.bandwidthBytesPerSec && candidate.weightsBytes) {
    if (device.bandwidthBytesPerSec / candidate.weightsBytes < role.speedFloorTps) return false;
  }
  return true;
}

function deviceOrder(role: SolverRole, devices: SolverDevice[], slots: Slot[]): SolverDevice[] {
  const rank = (device: SolverDevice): number => {
    if (role.runOn && role.runOn !== "auto") return 0;
    if (device.kind === "cpu") return role.prefersCpu ? 0 : 3;
    if (role.prefersCpu) return device.kind === "internal" ? 1 : 2;
    if (!role.critical && device.kind === "external") return 0;
    return device.kind === "internal" ? 1 : 2;
  };
  return [...devices].sort((a, b) => rank(a) - rank(b) || (b.usableBytes - loadOf(b, slots)) - (a.usableBytes - loadOf(a, slots)));
}

function useOf(devices: SolverDevice[], slots: Slot[]): DeviceUse[] {
  return devices.map((device) => {
    const here = slots.filter((slot) => slot.deviceId === device.id);
    const segments = here.map((slot) => {
      const candidate = slot.ladder[slot.rung]!;
      return { role: slot.role.role, label: candidate.label, bytes: candidate.needBytes, fileBytes: candidate.fileBytes, measured: candidate.measured, state: slot.role.residency === "resident" ? ("resident" as const) : ("onDemand" as const) };
    });
    const residentBytes = segments.filter((segment) => segment.state === "resident").reduce((sum, segment) => sum + segment.bytes, 0);
    const reserveBytes = segments.filter((segment) => segment.state === "onDemand").reduce((max, segment) => Math.max(max, segment.bytes), 0);
    return { id: device.id, name: device.name, kind: device.kind, usableBytes: device.usableBytes, residentBytes, reserveBytes, freeBytes: device.usableBytes - residentBytes - reserveBytes, segments };
  });
}

/** One solve over a fixed device list. `externalOk` lets optional roles use external devices. */
export function solve(devices: SolverDevice[], roles: SolverRole[], externalOk: boolean): SolveResult {
  const slots: Slot[] = roles
    .filter((role) => role.candidates.length > 0)
    .map((role) => ({ role, ladder: ladderOf(role), rung: 0, deviceId: null, runOn: role.runOn ?? "auto" }));
  const unavailable: SolveResult["unavailable"] = [];
  const shortfalls: Shortfall[] = [];
  const runOnUnmet: RunOnUnmet[] = [];
  const asked = new Map(slots.map((slot) => [slot.role.role, slot.runOn] as const));

  // Floors: critical roles first, then optional, each by priority.
  const order = [...slots].sort((a, b) => Number(b.role.critical) - Number(a.role.critical) || b.role.priority - a.role.priority);
  for (const slot of order) {
    const floor = slot.ladder[0]!;
    const tryPlace = (): number => {
      let bestFree = 0;
      for (const device of deviceOrder({ ...slot.role, runOn: slot.runOn }, devices, slots)) {
        if (!allowed(slot.role, floor, device, externalOk, slot.runOn)) continue;
        const free = device.usableBytes - loadOf(device, slots);
        bestFree = Math.max(bestFree, free);
        slot.deviceId = device.id;
        if (loadOf(device, slots) <= device.usableBytes) break;
        slot.deviceId = null;
      }
      return bestFree;
    };
    let bestFree = tryPlace();
    if (!slot.deviceId && slot.runOn !== "auto") {
      // The choice could not be kept. Name why, then fall back to Automatic, unless there is no such device at all:
      // then the feature waits for it (a feature never moves silently onto a card it was not asked to use).
      const name = (feature: string): string => slot.role.label ?? feature;
      const wanted = slot.runOn;
      const present = devices.filter((device) => runOnAllows(wanted, device) && (device.kind !== "external" || externalOk));
      const words = wanted === "internal" ? "the internal GPU" : wanted === "external" ? "the external GPU" : wanted === "cpu" ? "the processor" : "that card";
      if (wanted === "external" && slot.role.critical && !slot.role.runOnAck) {
        const reason = `${name(slot.role.role)} is set to run on the external GPU, but it stops whenever that card is unplugged. Accept that, or set it to Automatic.`;
        runOnUnmet.push({ role: slot.role.role, requested: wanted, gotDeviceId: null, reason });
        shortfalls.push({ role: slot.role.role, neededBytes: floor.needBytes, bestFreeBytes: 0, reason });
        continue;
      }
      if (wanted === "cpu" && !slot.role.cpuAllowed) {
        slot.runOn = "auto";
        tryPlace();
        const reason = `${name(slot.role.role)} cannot run on the processor${slot.deviceId ? `, so it runs on ${devices.find((device) => device.id === slot.deviceId)?.name ?? "another device"} instead` : ""}.`;
        runOnUnmet.push({ role: slot.role.role, requested: wanted, gotDeviceId: slot.deviceId, reason });
        if (slot.deviceId) continue;
        unavailable.push({ role: slot.role.role, reason });
        continue;
      }
      if (present.length === 0) {
        const reason = `${name(slot.role.role)} is set to run on ${words}, which is not available. ${name(slot.role.role)} is unavailable until it is.`;
        runOnUnmet.push({ role: slot.role.role, requested: wanted, gotDeviceId: null, reason });
        unavailable.push({ role: slot.role.role, reason });
        continue;
      }
      slot.runOn = "auto";
      bestFree = tryPlace();
      const reason = slot.deviceId
        ? `${name(slot.role.role)} could not run on ${words}: the smallest model needs ${gb(floor.needBytes)} and ${gb(Math.max(0, Math.max(...present.map((device) => device.usableBytes - loadOf(device, slots)))))} is free. It runs on ${devices.find((device) => device.id === slot.deviceId)?.name ?? "another device"} instead.`
        : `${name(slot.role.role)} could not run on ${words}: the smallest model needs ${gb(floor.needBytes)} and does not fit anywhere else either.`;
      runOnUnmet.push({ role: slot.role.role, requested: wanted, gotDeviceId: slot.deviceId, reason });
    }
    if (slot.deviceId) continue;
    const reason = `${slot.role.role} needs ${gb(floor.needBytes)} and the most free room is ${gb(Math.max(0, bestFree))}`;
    if (slot.role.critical) shortfalls.push({ role: slot.role.role, neededBytes: floor.needBytes, bestFreeBytes: Math.max(0, bestFree), reason });
    else unavailable.push({ role: slot.role.role, reason });
  }
  const placed = slots.filter((slot) => slot.deviceId);

  // Upgrades: critical roles first, then optional; best priority-weighted quality gain per extra byte.
  for (const critical of [true, false]) {
    for (;;) {
      let best: { slot: Slot; score: number } | null = null;
      for (const slot of placed) {
        if (slot.role.critical !== critical) continue;
        const next = slot.ladder[slot.rung + 1];
        const device = devices.find((candidate) => candidate.id === slot.deviceId)!;
        if (!next || next.quality <= slot.ladder[slot.rung]!.quality) continue;
        if (!allowed(slot.role, next, device, externalOk, slot.runOn)) continue;
        const before = loadOf(device, placed);
        slot.rung += 1;
        const after = loadOf(device, placed);
        slot.rung -= 1;
        if (after > device.usableBytes) continue;
        const score = (slot.role.priority * (next.quality - slot.ladder[slot.rung]!.quality)) / Math.max(after - before, 1);
        if (!best || score > best.score) best = { slot, score };
      }
      if (!best) break;
      best.slot.rung += 1;
    }
  }

  const placements: Placement[] = placed.map((slot) => {
    const candidate = slot.ladder[slot.rung]!;
    return { role: slot.role.role, candidateId: candidate.id, label: candidate.label, deviceId: slot.deviceId!, needBytes: candidate.needBytes, state: slot.role.residency === "resident" ? "resident" : "onDemand", runOn: asked.get(slot.role.role) ?? "auto" };
  });
  return { ok: shortfalls.length === 0, placements, unavailable, shortfalls, devices: useOf(devices, placed), runOnUnmet };
}

/** The plan for one set of ticked features: what always runs, what runs with everything attached, and why. */
export function planFit(devices: SolverDevice[], roles: SolverRole[]): FitPlan {
  // With an external device attached, the guaranteed plan is the critical roles alone: optional roles never
  // shrink a critical model on unplug, they only wait for the device. With none attached, both plans are the same.
  const hasExternal = devices.some((device) => device.kind === "external");
  const full = solve(devices, roles, true);
  const guaranteed = hasExternal
    ? solve(devices.filter((device) => device.kind !== "external"), roles.filter((role) => role.critical), false)
    : full;
  if (hasExternal) for (const role of roles.filter((entry) => !entry.critical)) guaranteed.unavailable.push({ role: role.role, reason: `${role.role} needs the external device` });
  const reasons: string[] = [];
  const nameOf = (role: RoleId): string => roles.find((entry) => entry.role === role)?.label ?? role;

  // A critical model smaller than it would be with no optional role ticked: name the optional role and the device.
  const optional = roles.filter((role) => !role.critical);
  if (optional.length) {
    const baseline = solve(devices, roles.filter((role) => role.critical), true);
    for (const placement of full.placements) {
      const was = baseline.placements.find((entry) => entry.role === placement.role);
      if (!was || was.candidateId === placement.candidateId) continue;
      const taker = full.placements.find((entry) => entry.deviceId === placement.deviceId && optional.some((role) => role.role === entry.role));
      const device = devices.find((entry) => entry.id === placement.deviceId);
      if (taker && device) reasons.push(`${nameOf(placement.role)}: ${was.label} becomes ${placement.label}, because ${nameOf(taker.role)} sets aside ${gb(taker.needBytes)} on ${device.name}.`);
    }
  }
  for (const placement of full.placements) {
    const device = devices.find((entry) => entry.id === placement.deviceId);
    if (device?.kind === "external") reasons.push(`${nameOf(placement.role)}: ${placement.label} runs on ${device.name} and stops when it is unplugged.`);
  }
  for (const entry of guaranteed.unavailable) reasons.push(`${nameOf(entry.role)}: ${entry.reason.replace(/\.$/, "")}.`);
  for (const entry of full.runOnUnmet) reasons.push(entry.reason);
  for (const entry of full.shortfalls) reasons.push(`Does not fit: ${entry.reason}. Untick a feature or add memory.`);
  return { guaranteed, full, reasons };
}
