// HW-CARE-01: the provider model. A provider reports devices, sensors and controls for the machine it runs on; the registry
// (registry.ts) owns sampling, history, alerts and every change. No provider is named anywhere outside providers/.
import { z } from "@hono/zod-openapi";

export const DeviceSchema = z.object({
  id: z.string(), kind: z.enum(["computer", "cpu", "gpu", "fan", "disk", "network", "other"]), name: z.string(), detail: z.string().nullable(),
  parent_id: z.string().nullable(), external: z.boolean(), provider: z.string(),
});
export const SensorSchema = z.object({
  id: z.string(), device_id: z.string(), kind: z.enum(["temperature", "fan_speed", "power", "load", "state"]), label: z.string(), unit: z.string(),
  value: z.number().nullable(), warn_at: z.number().nullable(), critical_at: z.number().nullable(),
});
const ControlValue = z.union([z.string(), z.number()]);
export const ControlSchema = z.object({
  id: z.string(), device_id: z.string(), label: z.string(), help: z.string(), kind: z.enum(["choice", "number"]),
  options: z.array(z.object({ value: z.string(), label: z.string() })), min: z.number().nullable(), max: z.number().nullable(), step: z.number().nullable(), unit: z.string().nullable(),
  value: ControlValue.nullable(), automatic: ControlValue.nullable(), writable: z.boolean(), reason: z.string().nullable(),
  held: z.object({ since: z.string(), expires_at: z.string() }).nullable(),
});
export const AlertSchema = z.object({ sensor_id: z.string(), device_id: z.string(), level: z.enum(["warning", "critical"]), message: z.string(), value: z.number(), limit: z.number() });
export const MachineSchema = z.object({ kind: z.enum(["laptop", "desktop", "server", "mac", "unknown"]), name: z.string(), egpu: z.boolean(), summary: z.string() });

export type Device = z.infer<typeof DeviceSchema>;
export type Sensor = z.infer<typeof SensorSchema>;
export type Control = z.infer<typeof ControlSchema>;
export type Alert = z.infer<typeof AlertSchema>;
export type Machine = z.infer<typeof MachineSchema>;
export type ControlValueT = string | number;

export interface Snapshot { devices: Device[]; sensors: Sensor[]; controls: Control[] }

/** Everything a provider may touch: files under `root`, commands, and the one root helper. Tests replace all three. */
export interface CareEnv {
  root: string;
  platform: NodeJS.Platform;
  run(cmd: string, args: string[], timeoutMs?: number): Promise<{ code: number; out: string }>;
  /** Runs one verb of the root helper; resolves with its exit code and output. Never throws. */
  helper(verb: string, args: string[]): Promise<{ code: number; out: string }>;
  helperInstalled(): boolean;
  readText(path: string): string | null;
  list(path: string): string[];
  exists(path: string): boolean;
  realpath(path: string): string | null;
  /** Last change time in ms since the epoch, or null. */
  mtime(path: string): number | null;
}

export interface Provider {
  id: string;
  /** Plain words for a person: what this provider reads and changes, and why it finds nothing here. Shown when it finds nothing. */
  why: (env: CareEnv) => string;
  /** Read everything this provider offers right now; an empty snapshot means "not on this machine". Must not throw. */
  read(env: CareEnv): Promise<Snapshot>;
  /** Apply a value already checked against the control's bounds. Resolves with an error message, or null on success. */
  apply(env: CareEnv, controlId: string, value: ControlValueT): Promise<string | null>;
}

export const sensor = (id: string, device_id: string, kind: Sensor["kind"], label: string, unit: string, value: number | null, warn_at: number | null = null, critical_at: number | null = null): Sensor => ({ id, device_id, kind, label, unit, value, warn_at, critical_at });
export const device = (id: string, kind: Device["kind"], name: string, provider: string, extra: Partial<Device> = {}): Device => ({ id, kind, name, detail: null, parent_id: null, external: false, provider, ...extra });
export const toNumber = (text: string | null | undefined): number | null => {
  if (text == null) return null;
  const n = Number.parseFloat(text.trim());
  return Number.isFinite(n) ? n : null;
};
