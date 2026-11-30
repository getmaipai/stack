import type { CareEnv, Provider, Snapshot } from "../types";
import { device, sensor, toNumber } from "../types";

// Chip names the hwmon provider reads, with a plain label. Anything else with a temperature is shown under its own chip name.
const LABELS: Record<string, string> = { coretemp: "Processor", nvme: "Disk", pch_cometlake: "Chipset", acpitz: "Board", iwlwifi_1: "Wireless card", k10temp: "Processor", cpu_thermal: "Processor", amdgpu: "Graphics" };
const SKIP_THERMAL = new Set(["INT3400 Thermal", "x86_pkg_temp", "acpitz", "pch_cometlake"]);

const milli = (text: string | null): number | null => { const n = toNumber(text); return n == null ? null : n / 1000; };

export const hwmonProvider: Provider = {
  id: "hwmon",
  why: (env) => (env.platform === "darwin" ? "A Mac gives programs no temperature or fan readings without administrator rights, so the Stack reads none here and changes nothing." : "This computer exposes no temperature sensors the Stack can read."),
  async read(env: CareEnv): Promise<Snapshot> {
    const out: Snapshot = { devices: [], sensors: [], controls: [] };
    if (env.platform !== "linux") return out;
    const seen = new Set<string>();
    for (const hw of env.list("/sys/class/hwmon")) {
      const base = `/sys/class/hwmon/${hw}`;
      const chip = (env.readText(`${base}/name`) ?? "").trim();
      if (!chip || ["ADP1", "BAT1", "BAT0", "AC"].includes(chip)) continue;
      const temps = env.list(base).filter((f) => /^temp\d+_input$/.test(f));
      if (temps.length === 0) continue;
      seen.add(chip);
      const id = `hwmon-${chip}`;
      const kind = chip === "nvme" ? "disk" : chip.startsWith("iwlwifi") ? "network" : "cpu";
      const name = LABELS[chip] ?? chip;
      out.devices.push(device(id, kind === "cpu" && !["coretemp", "k10temp", "cpu_thermal"].includes(chip) ? "other" : kind, name, "hwmon", { parent_id: "machine", detail: chip }));
      let hottest: number | null = null;
      for (const file of temps) {
        const n = file.slice(4, -6);
        const label = (env.readText(`${base}/temp${n}_label`) ?? "").trim();
        const value = milli(env.readText(`${base}/${file}`));
        const crit = milli(env.readText(`${base}/temp${n}_crit`)) ?? milli(env.readText(`${base}/temp${n}_max`));
        const warn = crit != null ? crit - 10 : null;
        if (chip === "coretemp") {
          if (/^core/i.test(label)) { if (value != null && (hottest == null || value > hottest)) hottest = value; continue; }
          out.sensors.push(sensor(`hwmon.${chip}.package`, id, "temperature", "Package", "C", value, warn, crit));
        } else {
          out.sensors.push(sensor(`hwmon.${chip}.${label ? label.toLowerCase().replace(/[^a-z0-9]+/g, "_") : `temp${n}`}`, id, "temperature", label || "Temperature", "C", value, warn, crit));
        }
      }
      if (chip === "coretemp") out.sensors.push(sensor("hwmon.coretemp.hottest_core", id, "temperature", "Hottest core", "C", hottest, 85, 98));
    }
    for (const zone of env.list("/sys/class/thermal").filter((z) => /^thermal_zone\d+$/.test(z))) {
      const type = (env.readText(`/sys/class/thermal/${zone}/type`) ?? "").trim();
      if (!type || SKIP_THERMAL.has(type) || seen.has(type)) continue;
      const value = milli(env.readText(`/sys/class/thermal/${zone}/temp`));
      if (value == null) continue;
      const id = `thermal-${type.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
      out.devices.push(device(id, "other", `Thermal zone ${type}`, "hwmon", { parent_id: "machine" }));
      out.sensors.push(sensor(`thermal.${id}`, id, "temperature", "Temperature", "C", value));
    }
    return out;
  },
  async apply() { return "The hwmon provider has no controls."; },
};
