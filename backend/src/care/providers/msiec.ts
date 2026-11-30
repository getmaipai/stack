// The msi-ec kernel module (MSI laptops with an embedded controller the module knows): live CPU and graphics fan and temperature,
// Cooler Boost, fan mode and shift mode. Sysfs files are root-writable only, so changes go through the root helper.
import type { CareEnv, Control, Provider, Snapshot } from "../types";
import { device, sensor, toNumber } from "../types";

const BASE = "/sys/devices/platform/msi-ec";
const CPU_WARN = 85, CPU_CRITICAL = 95;

const LABELS: Record<string, string> = { auto: "Automatic", basic: "Basic curve", advanced: "Advanced curve", turbo: "Turbo", eco: "Eco", comfort: "Comfort", sport: "Sport", on: "On", off: "Off" };
const words = (env: CareEnv, file: string): string[] => (env.readText(`${BASE}/${file}`) ?? "").split(/\s+/).filter(Boolean);
const one = (env: CareEnv, file: string): string | null => (env.readText(`${BASE}/${file}`) ?? "").trim() || null;

export const msiEcProvider: Provider = {
  id: "msi-ec",
  why: () => "Fan and performance controls for MSI laptops need the msi-ec driver, which this computer does not have loaded.",
  async read(env: CareEnv): Promise<Snapshot> {
    const out: Snapshot = { devices: [], sensors: [], controls: [] };
    if (!env.exists(BASE)) return out;
    const helperOk = env.helperInstalled();
    const fw = one(env, "fw_version");
    out.devices.push(
      device("msi-cpu-fan", "fan", "Laptop CPU fan", "msi-ec", { parent_id: "machine", detail: fw ? `embedded controller ${fw}` : null }),
      device("msi-gpu-fan", "fan", "Laptop graphics fan", "msi-ec", { parent_id: "machine", detail: fw ? `embedded controller ${fw}` : null }),
    );
    out.sensors.push(
      sensor("msi-ec.cpu.temp", "msi-cpu-fan", "temperature", "CPU temperature", "C", toNumber(one(env, "cpu/realtime_temperature")), CPU_WARN, CPU_CRITICAL),
      sensor("msi-ec.cpu.fan", "msi-cpu-fan", "fan_speed", "CPU fan", "%", toNumber(one(env, "cpu/realtime_fan_speed"))),
      sensor("msi-ec.gpu.temp", "msi-gpu-fan", "temperature", "Graphics temperature", "C", toNumber(one(env, "gpu/realtime_temperature")), 83, 92),
      sensor("msi-ec.gpu.fan", "msi-gpu-fan", "fan_speed", "Graphics fan", "%", toNumber(one(env, "gpu/realtime_fan_speed"))),
    );
    const choice = (id: string, file: string, label: string, help: string, options: string[], automatic: string | null): Control | null => {
      const value = one(env, file);
      if (value == null || options.length === 0) return null;
      return {
        id: `msi-ec.${id}`, device_id: "msi-cpu-fan", label, help, kind: "choice", options: options.map((o) => ({ value: o, label: LABELS[o] ?? o })), min: null, max: null, step: null, unit: null,
        value, automatic, writable: helperOk, reason: helperOk ? null : "The root helper is not installed on this computer.", held: null,
      };
    };
    for (const control of [
      choice("cooler_boost", "cooler_boost", "Cooler Boost", "Runs both fans at full speed. Loud. Automatic is off.", ["on", "off"], "off"),
      choice("fan_mode", "fan_mode", "Fan mode", "How the laptop picks fan speed. Automatic lets the computer decide.", words(env, "available_fan_modes"), "auto"),
      choice("shift_mode", "shift_mode", "Performance mode", "How hard the processor may run. Turbo is fastest and hottest; Eco is coolest.", words(env, "available_shift_modes"), null),
    ]) if (control) out.controls.push(control);
    return out;
  },
  async apply(env, controlId, value) {
    const m = /^msi-ec\.(cooler_boost|fan_mode|shift_mode)$/.exec(controlId);
    if (!m) return "Unknown control.";
    const r = await env.helper("msi-ec", [m[1]!, String(value)]);
    return r.code === 0 ? null : (r.out.trim() || "The helper refused the change.");
  },
};
