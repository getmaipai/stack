// Tells the person when a "Run on" choice could not be kept (docs/plans/run-on-pin-2026-12-01.md): one health item per feature, and one
// `fit.run_on_unmet` event each time that feature's state changes, never repeated while nothing changed.
import { emitWatchEvent } from "@/lib/events";
import { raise, resolve as resolveHealth } from "@/lib/health";
import type { FitView } from "@/lib/fitSolverRun";

const last = new Map<string, string>();

export function reportRunOn(view: FitView): void {
  for (const entry of view.run_on) {
    const code = `fit.run-on-unmet.${entry.feature}`;
    const before = last.get(entry.feature) ?? null;
    if (!entry.unmet) {
      if (before !== null) { last.delete(entry.feature); resolveHealth(code); }
      continue;
    }
    const key = `${entry.value}|${entry.unmet.got_device_id}|${entry.unmet.reason}`;
    raise({ code, severity: "warning", title: `${entry.label} cannot run where you asked`, text: entry.unmet.reason, cause: "The device chosen under Run on is missing or too small for this feature.", fix: { label: "Change where it runs", action: "open_screen", screen: "models" } });
    if (before === key) continue;
    last.set(entry.feature, key);
    emitWatchEvent("fit.run_on_unmet", { feature: entry.feature, requested: entry.value, got: entry.unmet.got_device_id, reason: entry.unmet.reason });
  }
}
export function __resetRunOnReportForTests(): void { last.clear(); }
