// "Run on": which kind of device a feature must use (docs/plans/run-on-pin-2026-12-01.md). One definition: the declared settings
// `stack.roles.<role>.run_on` and `.run_on_ack` (settings.ts) are pushed here, so the solver run and the routes read one place.
import { ROLE_IDS, type RoleId } from "@/roles";

export const RUN_ON_CHOICES = ["auto", "internal", "external", "cpu"] as const;
/** A kind of device, or `device:<id>` for one named card. */
export type RunOn = (typeof RUN_ON_CHOICES)[number] | `device:${string}`;

export function isRunOn(value: unknown): value is RunOn {
  return typeof value === "string" && ((RUN_ON_CHOICES as readonly string[]).includes(value) || (value.startsWith("device:") && value.length > 7));
}

const choices = new Map<string, RunOn>();
const acknowledged = new Set<string>();

export function setRunOnChoices(next: { choice: Record<string, string>; ack: Iterable<string> }): void {
  choices.clear(); acknowledged.clear();
  for (const [role, value] of Object.entries(next.choice)) if (isRunOn(value) && value !== "auto") choices.set(role, value);
  for (const role of next.ack) acknowledged.add(role);
}
export function runOnOf(role: string): RunOn { return choices.get(role) ?? "auto"; }
/** True when the person accepted that a critical feature pinned to an external card stops when it is unplugged. */
export function runOnAcknowledged(role: string): boolean { return acknowledged.has(role); }
export function storedRunOn(): { runOn: Record<string, RunOn>; ack: string[] } {
  return { runOn: Object.fromEntries(ROLE_IDS.filter((role) => choices.has(role)).map((role) => [role, choices.get(role)!])), ack: ROLE_IDS.filter((role) => acknowledged.has(role)) };
}
export function __resetRunOnForTests(): void { choices.clear(); acknowledged.clear(); }
export type { RoleId };
