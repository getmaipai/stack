import type { CareEnv, Control, Provider, Snapshot } from "../types";
import { device, sensor, toNumber } from "../types";

const FIELDS = "index,name,pci.bus_id,temperature.gpu,fan.speed,power.draw,power.limit,power.min_limit,power.max_limit,power.default_limit,utilization.gpu,clocks_throttle_reasons.active";
// Slowdown for the 20 and 30 series is around 90 C; warn early so there is time to act.
const GPU_WARN = 83, GPU_CRITICAL = 92;

const cell = (text: string | undefined): number | null => (text == null || /n\/a|not supported|\[/i.test(text) ? null : toNumber(text));

export function pciPath(busId: string): string {
  const m = /^(?:[0-9a-f]{4,8}):([0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])$/i.exec(busId.trim());
  return m ? `0000:${m[1]!.toLowerCase()}` : busId.toLowerCase();
}

export const nvidiaProvider: Provider = {
  id: "nvidia",
  why: (env) => (env.platform === "darwin" ? "Not available on a Mac: it has no NVIDIA graphics card." : "No NVIDIA graphics card was found, or its driver is not installed."),
  async read(env: CareEnv): Promise<Snapshot> {
    const empty: Snapshot = { devices: [], sensors: [], controls: [] };
    const result = await env.run("nvidia-smi", [`--query-gpu=${FIELDS}`, "--format=csv,noheader,nounits"]);
    if (result.code !== 0) return empty;
    const snapshot: Snapshot = { devices: [], sensors: [], controls: [] };
    const helperOk = env.helperInstalled();
    for (const line of result.out.split("\n")) {
      const c = line.split(",").map((s) => s.trim());
      if (c.length < 12 || !c[0] || !/^\d+$/.test(c[0])) continue;
      const index = c[0], id = `gpu${index}`;
      const external = (env.readText(`/sys/bus/pci/devices/${pciPath(c[2] ?? "")}/removable`) ?? "").trim() === "removable";
      const throttle = Number.parseInt(c[11] ?? "", 16);
      snapshot.devices.push(device(id, "gpu", c[1] ?? `Graphics card ${index}`, "nvidia", { parent_id: "machine", external, detail: external ? "external, over Thunderbolt" : "inside the computer" }));
      snapshot.sensors.push(
        sensor(`nvidia.${id}.temp`, id, "temperature", "Temperature", "C", cell(c[3]), GPU_WARN, GPU_CRITICAL),
        sensor(`nvidia.${id}.fan`, id, "fan_speed", "Fan", "%", cell(c[4])),
        sensor(`nvidia.${id}.power`, id, "power", "Power", "W", cell(c[5])),
        sensor(`nvidia.${id}.load`, id, "load", "Busy", "%", cell(c[10])),
        sensor(`nvidia.${id}.slowed`, id, "state", "Slowed by heat or power", "", Number.isFinite(throttle) ? (throttle & 0x0e8 ? 1 : 0) : null),
      );
      const min = cell(c[7]), max = cell(c[8]), def = cell(c[9]);
      if (min != null && max != null && def != null && cell(c[6]) != null) {
        const control: Control = {
          id: `nvidia.${id}.power_limit`, device_id: id, label: "Power limit", kind: "number", options: [], min, max, step: 5, unit: "W",
          help: "Caps how much power the card may draw. A lower cap runs cooler and quieter and slows heavy work. The card's own default is automatic.",
          value: cell(c[6]), automatic: def, writable: helperOk, reason: helperOk ? null : "The root helper is not installed on this computer.", held: null,
        };
        snapshot.controls.push(control);
      }
    }
    return snapshot;
  },
  async apply(env, controlId, value) {
    const m = /^nvidia\.gpu(\d+)\.power_limit$/.exec(controlId);
    if (!m) return "Unknown control.";
    const r = await env.helper("gpu-power-limit", [m[1]!, String(Math.round(Number(value)))]);
    return r.code === 0 ? null : (r.out.trim() || "The helper refused the change.");
  },
};
