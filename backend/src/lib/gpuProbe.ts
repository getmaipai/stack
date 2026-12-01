// Per-card graphics probe for the fit solver (docs/plans/fit-solver-2026-11-30.md, phase 2).
// Core's probe sums every CUDA card into one pool; the solver needs each card alone, with where it is plugged in.
// Linux: the kernel marks a PCI device `removable` when it sits behind an external-facing port (Thunderbolt, USB4,
// OCuLink dock), on the device or on any bridge above it. Measured on the MSI laptop 2026-11-30: the internal card
// has no such mark, the Razer Core X card reports `removable`. Only NVIDIA through `nvidia-smi` is read.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "@/lib/fs";
import { promisify } from "node:util";
import type { SolverDevice } from "@/lib/fitSolver";
import { deviceBudget } from "@/lib/fitSolver";
import type { HardwareInfo } from "@/lib/hardware";
import { hasUnifiedMemory } from "@/lib/hardware";

const execFileAsync = promisify(execFile);
const GIB = 1_073_741_824;
const MIB = 1_048_576;

export type GpuBus = "thunderbolt" | "pcie" | "unknown";

export interface GpuCard {
  /** Stable across a re-plug: the PCI bus id lower-cased, or `gpu<index>` when none is reported. */
  id: string;
  index: number;
  name: string;
  busId: string | null;
  /** The driver's card identity (`GPU-...`). Unlike an index it survives another card being unplugged, so engines are pinned by it. */
  uuid: string | null;
  totalBytes: number;
  /** Memory the driver holds back for itself, as `nvidia-smi` reports it. */
  reservedBytes: number;
  usedBytes: number;
  displayActive: boolean;
  kind: "internal" | "external";
  bus: GpuBus;
  /** External cards can disappear at any moment. */
  volatile: boolean;
}

/** What the kernel says about one PCI device; injected so tests need no /sys. */
export interface PciFacts {
  /** The device's real sysfs path, whose segments are the bridges above it. */
  realPath: string;
  /** Contents of `removable` for the device and each bridge above it, nearest first. */
  removable: string[];
}

export function classifyBus(facts: PciFacts | null): { kind: "internal" | "external"; bus: GpuBus } {
  if (!facts) return { kind: "internal", bus: "unknown" };
  const external = facts.removable.some((value) => value.trim() === "removable");
  if (!external) return { kind: "internal", bus: "pcie" };
  return { kind: "external", bus: "thunderbolt" };
}

/** Bytes a model may use on a card: total less the driver reserve, a display allowance when it drives a screen, and the margin. */
export function cardBudget(card: Pick<GpuCard, "totalBytes" | "reservedBytes" | "displayActive">): number {
  return deviceBudget(card.totalBytes, card.reservedBytes + (card.displayActive ? 0.5 * GIB : 0));
}

function readPci(busId: string): PciFacts | null {
  try {
    // nvidia-smi prints 00000000:0B:00.0; sysfs wants 0000:0b:00.0.
    const short = busId.toLowerCase().replace(/^0{4}(?=[0-9a-f]{4}:)/, "");
    const base = `/sys/bus/pci/devices/${short}`;
    if (!existsSync(base)) return null;
    const realPath = realpathSync(base);
    const removable: string[] = [];
    const parts = realPath.split("/");
    for (let i = parts.length; i > 4; i--) {
      const dir = parts.slice(0, i).join("/");
      if (!/\/[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/.test(dir)) continue;
      try { removable.push(readFileSync(`${dir}/removable`, "utf8")); } catch { /* attribute absent */ }
    }
    return { realPath, removable };
  } catch { return null; }
}

/** Parse `nvidia-smi --query-gpu=index,name,pci.bus_id,memory.total,memory.used,memory.reserved,display_active,uuid --format=csv,noheader,nounits`. */
export function parseCards(csv: string, pci: (busId: string) => PciFacts | null = process.platform === "linux" ? readPci : () => null): GpuCard[] {
  return csv.trim().split("\n").flatMap((line): GpuCard[] => {
    const p = line.split(",").map((part) => part.trim());
    if (p.length < 4) return [];
    const index = parseInt(p[0] ?? "", 10);
    const totalMiB = parseInt(p[3] ?? "", 10);
    if (Number.isNaN(index) || Number.isNaN(totalMiB)) return [];
    const busId = p[2] && p[2] !== "N/A" ? p[2] : null;
    const { kind, bus } = classifyBus(busId ? pci(busId) : null);
    const num = (value: string | undefined): number => { const n = parseInt(value ?? "", 10); return Number.isNaN(n) ? 0 : n * MIB; };
    return [{
      id: busId ? busId.toLowerCase() : `gpu${index}`, index, name: p[1] ?? `GPU ${index}`, busId, uuid: p[7] && p[7] !== "N/A" ? p[7] : null,
      totalBytes: totalMiB * MIB, usedBytes: num(p[4]), reservedBytes: num(p[5]),
      displayActive: /^enabled$/i.test(p[6] ?? ""), kind, bus, volatile: kind === "external",
    }];
  });
}

export async function probeCards(): Promise<GpuCard[]> {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", ["--query-gpu=index,name,pci.bus_id,memory.total,memory.used,memory.reserved,display_active,uuid", "--format=csv,noheader,nounits"], { timeout: 8_000 });
    return parseCards(stdout);
  } catch { return []; }
}

/** Fraction of unified memory a model may take on Apple silicon (the Metal working-set limit). */
const UNIFIED_SHARE = 0.75;
/** System memory kept for the operating system and the Stack's own processes when the processor serves models. */
const SYSTEM_RESERVE = 6 * GIB;

/** The memory devices the solver sees: each card alone, then the processor pool. A Mac is one internal device. */
export function solverDevices(hw: HardwareInfo, cards: GpuCard[]): SolverDevice[] {
  const ramBytes = hw.totalRamGb * GIB;
  if (hasUnifiedMemory(hw) && cards.length === 0) {
    const bytes = (hw.unifiedMemoryGb > 0 ? hw.unifiedMemoryGb : hw.totalRamGb) * GIB;
    return [{ id: "unified", name: hw.computerName ?? "Unified memory", kind: "internal", usableBytes: deviceBudget(bytes * UNIFIED_SHARE, 0) }];
  }
  const devices: SolverDevice[] = cards.map((card) => ({ id: card.id, name: card.name, kind: card.kind, usableBytes: cardBudget(card) }));
  devices.push({ id: "cpu", name: "System memory", kind: "cpu", usableBytes: Math.max(0, ramBytes - SYSTEM_RESERVE) });
  return devices;
}
