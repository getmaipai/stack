// HW-CARE-01: the registry. It runs every provider, keeps an hour of readings, derives alerts from each sensor's limits and is the only
// place a control changes. A change is a hold with a lease; every hold returns to automatic when its lease ends, when the Stack stops or
// starts again, and the moment a critical alert fires. Monitoring never needs the management setting; changes always do.
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { settingValues } from "@/settings";
import { careEnv } from "./env";
import { machineProvider } from "./providers/machine";
import { nvidiaProvider } from "./providers/nvidia";
import { hwmonProvider } from "./providers/hwmon";
import { msiEcProvider } from "./providers/msiec";
import { razerPadProvider } from "./providers/razerpad";
import type { Alert, Control, ControlValueT, Device, Machine, Provider, Sensor, Snapshot } from "./types";
import { externalCards } from "./providers/machine";

export const SAMPLE_MS = 10_000;
export const HISTORY_POINTS = 360; // one hour at 10 s
const HOLDS_KEY = "care.holds";

export const PROVIDERS: Provider[] = [machineProvider, nvidiaProvider, hwmonProvider, msiEcProvider, razerPadProvider];

interface Hold { control_id: string; provider: string; to: ControlValueT; revert_to: ControlValueT | null; since: number; expires: number }
export class CareError extends Error { constructor(readonly code: "unknown_control" | "not_allowed" | "not_writable" | "out_of_bounds" | "failed", message: string) { super(message); } }

let unavailable: Array<{ provider: string; reason: string }> = [];
let snapshot: Snapshot = { devices: [], sensors: [], controls: [] };
let machine: Machine = { kind: "unknown", name: "This computer", egpu: false, summary: "Hardware not read yet." };
let sampledAt: number | null = null;
const history = new Map<string, Array<[number, number]>>();
const holds = new Map<string, Hold>();
let now = (): number => Date.now();
export function __setNowForTests(fn: (() => number) | null): void { now = fn ?? (() => Date.now()); }

const readKey = (key: string) => db.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).get()?.value ?? null;
const writeKey = (key: string, value: string) => db.insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } }).run();
function saveHolds(): void { try { writeKey(HOLDS_KEY, JSON.stringify([...holds.values()])); } catch { /* the database may be closed during shutdown */ } }

export const managementAllowed = (): boolean => settingValues()["stack.care.management"] === true;
const leaseMs = (): number => Math.min(240, Math.max(1, Number(settingValues()["stack.care.lease_minutes"] ?? 15))) * 60_000;

function describeMachine(devices: Device[]): Machine {
  const computer = devices.find((d) => d.kind === "computer");
  const kindWord = computer?.detail ?? null;
  const kind = (["laptop", "desktop", "server", "mac"].includes(kindWord ?? "") ? kindWord : computer?.name && /mac/i.test(computer.name) ? "mac" : "unknown") as Machine["kind"];
  const gpus = devices.filter((d) => d.kind === "gpu");
  const egpu = gpus.some((g) => g.external);
  const noun = kind === "laptop" ? "Laptop" : kind === "desktop" ? "Desktop computer" : kind === "server" ? "Server" : kind === "mac" ? "Mac" : "Computer";
  const internal = gpus.filter((g) => !g.external).length, external = gpus.length - internal;
  const parts = [noun + (egpu ? " with an eGPU" : "")];
  if (gpus.length) parts.push(`${internal ? `${internal} built-in graphics ${internal === 1 ? "card" : "cards"}` : ""}${internal && external ? ", " : ""}${external ? `${external} external` : ""}`);
  return { kind, name: computer?.name ?? "This computer", egpu, summary: parts.filter(Boolean).join(": ") };
}

function alertsFrom(sensors: Sensor[]): Alert[] {
  const out: Alert[] = [];
  for (const s of sensors) {
    if (s.value == null) continue;
    if (s.critical_at != null && s.value >= s.critical_at) out.push({ sensor_id: s.id, device_id: s.device_id, level: "critical", message: `${s.label} is ${Math.round(s.value)} ${s.unit}, at or past its limit of ${s.critical_at} ${s.unit}.`, value: s.value, limit: s.critical_at });
    else if (s.warn_at != null && s.value >= s.warn_at) out.push({ sensor_id: s.id, device_id: s.device_id, level: "warning", message: `${s.label} is ${Math.round(s.value)} ${s.unit}, above ${s.warn_at} ${s.unit}.`, value: s.value, limit: s.warn_at });
  }
  return out;
}

/** Read every provider once, store the readings, expire leases and give control back on a critical alert. */
export async function sample(): Promise<void> {
  const env = careEnv();
  const merged: Snapshot = { devices: [], sensors: [], controls: [] };
  const missing: Array<{ provider: string; reason: string }> = [];
  for (const provider of PROVIDERS) {
    try {
      const part = await provider.read(env);
      if (part.devices.length === 0) missing.push({ provider: provider.id, reason: provider.why(env) });
      merged.devices.push(...part.devices); merged.sensors.push(...part.sensors); merged.controls.push(...part.controls);
    } catch { /* one broken provider never hides the others */ }
  }
  snapshot = merged;
  unavailable = missing;
  sampledAt = now();
  machine = describeMachine(merged.devices);
  if (env.platform === "linux") machine = { ...machine, egpu: machine.egpu || externalCards(env).length > 0 };
  for (const s of merged.sensors) {
    if (s.value == null) continue;
    const points = history.get(s.id) ?? [];
    points.push([sampledAt, s.value]);
    if (points.length > HISTORY_POINTS) points.shift();
    history.set(s.id, points);
  }
  const t = now();
  for (const hold of [...holds.values()]) if (hold.expires <= t) await release(hold.control_id, "the hold ended").catch(() => {});
  if (holds.size > 0 && alertsFrom(merged.sensors).some((a) => a.level === "critical")) await revertAll("a temperature reached its critical limit");
}

function providerFor(controlId: string): Provider | undefined { return PROVIDERS.find((p) => controlId === p.id || controlId.startsWith(`${p.id}.`)); }

export function overview() {
  const t = now();
  const controls: Control[] = snapshot.controls.map((c) => {
    const hold = holds.get(c.id);
    return { ...c, held: hold ? { since: new Date(hold.since).toISOString(), expires_at: new Date(hold.expires).toISOString() } : null };
  });
  return {
    machine, sampled_at: sampledAt ? new Date(sampledAt).toISOString() : null,
    management: { allowed: managementAllowed(), setting: "stack.care.management", lease_minutes: leaseMs() / 60_000, helper_installed: careEnv().helperInstalled() },
    devices: snapshot.devices, sensors: snapshot.sensors, controls, alerts: alertsFrom(snapshot.sensors), unavailable, now: new Date(t).toISOString(),
  };
}

export function sensorHistory(sensorId: string, minutes: number): Array<{ t: string; v: number }> | null {
  if (!snapshot.sensors.some((s) => s.id === sensorId)) return null;
  const since = now() - minutes * 60_000;
  return (history.get(sensorId) ?? []).filter(([t]) => t >= since).map(([t, v]) => ({ t: new Date(t).toISOString(), v }));
}

function inBounds(control: Control, value: ControlValueT): string | null {
  if (control.kind === "choice") return control.options.some((o) => o.value === String(value)) ? null : `"${value}" is not one of: ${control.options.map((o) => o.value).join(", ")}.`;
  const n = Number(value);
  if (!Number.isFinite(n)) return "The value must be a number.";
  if (control.min != null && n < control.min) return `The lowest allowed is ${control.min} ${control.unit ?? ""}.`.trim();
  if (control.max != null && n > control.max) return `The highest allowed is ${control.max} ${control.unit ?? ""}.`.trim();
  return null;
}

/** Hold a control at `value` until its lease ends. */
export async function setControl(controlId: string, value: ControlValueT): Promise<ReturnType<typeof overview>> {
  const control = snapshot.controls.find((c) => c.id === controlId);
  const provider = providerFor(controlId);
  if (!control || !provider) throw new CareError("unknown_control", "This computer has no control with that id.");
  if (!managementAllowed()) throw new CareError("not_allowed", "Hardware changes are off. Turn on \"Allow the Stack to change fans and power limits\" in Settings first.");
  if (!control.writable) throw new CareError("not_writable", control.reason ?? "This control cannot be changed.");
  const bad = inBounds(control, value);
  if (bad) throw new CareError("out_of_bounds", bad);
  const previous = holds.get(controlId);
  const failure = await provider.apply(careEnv(), controlId, value);
  if (failure) throw new CareError("failed", failure);
  const t = now();
  holds.set(controlId, { control_id: controlId, provider: provider.id, to: value, revert_to: previous ? previous.revert_to : (control.automatic ?? control.value), since: previous?.since ?? t, expires: t + leaseMs() });
  saveHolds();
  await sample();
  return overview();
}

async function release(controlId: string, _why: string): Promise<boolean> {
  const hold = holds.get(controlId);
  if (!hold) return true;
  const provider = providerFor(controlId);
  const control = snapshot.controls.find((c) => c.id === controlId);
  let target = hold.revert_to ?? control?.automatic ?? null;
  if (target == null) return false;
  if (control?.automatic != null) target = control.automatic;
  const failure = provider ? await provider.apply(careEnv(), controlId, target) : "provider gone";
  if (failure) return false;
  holds.delete(controlId);
  saveHolds();
  return true;
}

/** Give one control back to automatic. */
export async function revertControl(controlId: string): Promise<ReturnType<typeof overview>> {
  if (!snapshot.controls.some((c) => c.id === controlId) && !holds.has(controlId)) throw new CareError("unknown_control", "This computer has no control with that id.");
  if (holds.has(controlId) && !(await release(controlId, "asked"))) throw new CareError("failed", "The control could not be given back. Check the root helper and try again.");
  await sample();
  return overview();
}

/** The fail-safe: every hold goes back. Used on a critical alert, at stop and at start. */
export async function revertAll(_why: string): Promise<number> {
  let failed = 0;
  for (const id of [...holds.keys()]) if (!(await release(id, _why))) failed++;
  return failed;
}

/** After a crash the previous run's holds are still in force on the machine; put each back before anything else. */
export async function recoverHolds(): Promise<void> {
  const raw = readKey(HOLDS_KEY);
  if (!raw) return;
  let list: Hold[] = [];
  try { list = JSON.parse(raw) as Hold[]; } catch { return; }
  if (list.length === 0) return;
  await sample();
  for (const h of list) holds.set(h.control_id, { ...h, expires: 0 });
  await revertAll("the Stack started again");
}

export function startCare(): () => void {
  void recoverHolds().then(() => sample()).catch(() => {});
  const timer = setInterval(() => { void sample().catch(() => {}); }, SAMPLE_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => { clearInterval(timer); void revertAll("the Stack stopped"); };
}

export function __resetCareForTests(): void { snapshot = { devices: [], sensors: [], controls: [] }; unavailable = []; sampledAt = null; history.clear(); holds.clear(); now = () => Date.now(); }
