// The hot-plug watcher (fit solver, phase 4): when a graphics card appears or disappears it re-runs the plan, pins each role to
// its new device, restarts the roles that moved (restartRole drains: it waits for the running request) and says so on the event feed.
// Critical roles sit on internal devices, so an unplug never touches them; only optional roles that lived on the card move or go.
import { emitWatchEvent } from "@/lib/events";
import { currentDevices, planView, type FitView } from "@/lib/fitSolverRun";
import { setAssignments, type Assignment } from "@/lib/fitAssignment";
import { probeCards, type GpuCard } from "@/lib/gpuProbe";
import { detectHardware } from "@/lib/hardware";
import { reportRunOn } from "@/lib/runOnReport";
import { logger } from "@/lib/log";
import type { RoleId } from "@/roles";

export interface AppliedRequest { features: string[]; pins: Record<string, string> }
export interface WatchDeps {
  probe: () => Promise<GpuCard[]>;
  applied: () => AppliedRequest | null;
  restart: (role: RoleId) => Promise<void>;
  loadModel: (role: RoleId, model: string) => Promise<unknown>;
  emit: (id: "fit.devices_changed" | "fit.role_moved" | "fit.run_on_unmet", data: Record<string, unknown>) => void;
  intervalMs: number;
  /** Raises or clears the Run on health items and events for a plan. */
  report?: (plan: FitView) => void;
}

/** Role-to-assignment map for a plan: the card's driver identity, or the processor. */
export function assignmentsFor(plan: FitView["full"], cards: GpuCard[]): Map<RoleId, Assignment> {
  const out = new Map<RoleId, Assignment>();
  if (cards.length === 0) return out;
  for (const placement of plan.placements) {
    const card = cards.find((c) => c.id === placement.device_id);
    if (card?.uuid) out.set(placement.role as RoleId, { kind: "gpu", uuid: card.uuid });
    else if (placement.device_id === "cpu") out.set(placement.role as RoleId, { kind: "cpu" });
  }
  return out;
}

const signature = (cards: GpuCard[]): string => cards.map((card) => card.id).sort().join("|");

export class FitWatcher {
  private last: string | null = null;
  private previous: FitView | null = null;
  private lastCards: GpuCard[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  constructor(private readonly deps: WatchDeps) {}

  /** One check. Returns true when the device list changed. */
  async tick(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const cards = await this.deps.probe();
      const sig = signature(cards);
      const request = this.deps.applied();
      if (this.last === null) {
        this.last = sig; this.lastCards = cards;
        if (request) { this.previous = await this.plan(cards, request); setAssignments(assignmentsFor(this.previous.full, cards)); }
        return false;
      }
      if (sig === this.last) return false;
      const before = new Set(this.lastCards.map((card) => card.id));
      const now = new Set(cards.map((card) => card.id));
      const added = cards.filter((card) => !before.has(card.id));
      const removed = this.lastCards.filter((card) => !now.has(card.id));
      this.last = sig; this.lastCards = cards;
      const next = request ? await this.plan(cards, request) : null;
      this.deps.emit("fit.devices_changed", {
        added: added.map((c) => ({ id: c.id, name: c.name, kind: c.kind, total_bytes: c.totalBytes })),
        removed: removed.map((c) => ({ id: c.id, name: c.name, kind: c.kind, total_bytes: c.totalBytes })),
        guaranteed_ok: next ? next.guaranteed.ok : null,
      });
      if (next) { await this.move(next, cards, removed); this.deps.report?.(next); }
      return true;
    } catch (error) {
      logger.appendLine(JSON.stringify({ event: "fit.watch.error", error: (error as Error).message }));
      return false;
    } finally { this.running = false; }
  }

  private async plan(cards: GpuCard[], request: AppliedRequest): Promise<FitView> {
    return planView(await currentDevices(await detectHardware(), cards), request);
  }

  private async move(next: FitView, cards: GpuCard[], removed: GpuCard[]): Promise<void> {
    const before = this.previous;
    setAssignments(assignmentsFor(next.full, cards));
    const name = (id: string | undefined, list: GpuCard[]): string | null => (id ? list.find((c) => c.id === id)?.name ?? (id === "cpu" ? "System memory" : id) : null);
    const features = new Set([...(before?.full.placements ?? []), ...next.full.placements].map((p) => p.feature));
    for (const feature of features) {
      const was = before?.full.placements.find((p) => p.feature === feature);
      const is = next.full.placements.find((p) => p.feature === feature);
      if (was && is && was.device_id === is.device_id && was.model === is.model) continue;
      const role = (is ?? was)!.role as RoleId;
      const reason = !is ? `${feature} needs a card that is no longer plugged in` : !was ? `${feature} can now run on ${name(is.device_id, cards)}` : was.device_id !== is.device_id ? `${feature} moves from ${name(was.device_id, [...cards, ...removed])} to ${name(is.device_id, cards)}` : `${feature} changes from ${was.label} to ${is.label}`;
      try {
        if (is && was && was.model !== is.model) await this.deps.loadModel(role, is.model);
        else await this.deps.restart(role);
      } catch (error) { logger.appendLine(JSON.stringify({ event: "fit.watch.move_failed", feature, error: (error as Error).message })); }
      this.deps.emit("fit.role_moved", { feature, role, from: was ? { device_id: was.device_id, model: was.model } : null, to: is ? { device_id: is.device_id, model: is.model } : null, reason });
    }
    this.previous = next;
  }

  /** Seed the watcher's memory of the last plan, so the first change after an apply moves roles. */
  remember(plan: FitView, cards: GpuCard[]): void { this.previous = plan; setAssignments(assignmentsFor(plan.full, cards)); }

  start(): () => void {
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.deps.intervalMs);
    return () => { if (this.timer) clearInterval(this.timer); this.timer = null; };
  }
}

let watcher: FitWatcher | null = null;
export function fitWatcher(): FitWatcher | null { return watcher; }

/** Daemon wiring. Polls every five seconds: `nvidia-smi` is a short call and a Thunderbolt hot-plug is rare. */
export async function startFitWatch(): Promise<() => void> {
  const { readApplied } = await import("@/routes/fitSolver");
  const { restartRole, loadModelForRole } = await import("@/lib/supervisor");
  watcher = new FitWatcher({
    probe: probeCards,
    applied: () => { const a = readApplied(); return a ? { features: a.features, pins: a.pins } : null; },
    restart: (role) => restartRole(role, "device-change"),
    loadModel: (role, model) => loadModelForRole(role, model),
    emit: (id, data) => emitWatchEvent(id, data),
    intervalMs: 5000,
    report: reportRunOn,
  });
  return watcher.start();
}
