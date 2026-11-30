// HW-CARE-01: every provider against fake sysfs and fake nvidia-smi output, then the registry's rules for changes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "@/app";
import { realEnv, __setCareEnvForTests } from "@/care/env";
import { __resetCareForTests, __setNowForTests, overview, revertAll, revertControl, sample, sensorHistory, setControl, CareError } from "@/care/registry";
import { __resetPadForTests } from "@/care/providers/razerpad";
import type { CareEnv } from "@/care/types";
import { __resetSettingsForTests, updateSettings } from "@/settings";

const NVIDIA = [
  "0, NVIDIA GeForce RTX 2070 Super with Max-Q Design, 00000000:01:00.0, 33, [N/A], 10.44, [N/A], 1.00, 90.00, 90.00, 0, 0x0000000000000001",
  "1, NVIDIA GeForce RTX 3070, 00000000:0B:00.0, 25, 35, 17.61, 220.00, 100.00, 240.00, 220.00, 0, 0x0000000000000001",
].join("\n");

let root = "";
let helperCalls: string[][] = [];
let helperExit = 0;
let helperPresent = true;
let nvidia = NVIDIA;
const put = (path: string, text: string) => { const f = join(root, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };

function buildRoot(): void {
  put("sys/class/dmi/id/chassis_type", "10\n"); put("sys/class/dmi/id/product_name", "GS75 Stealth 10SFS\n"); put("sys/class/dmi/id/sys_vendor", "Micro-Star International Co., Ltd.\n");
  put("sys/bus/pci/devices/0000:01:00.0/class", "0x030000\n");
  put("sys/bus/pci/devices/0000:0b:00.0/class", "0x030000\n"); put("sys/bus/pci/devices/0000:0b:00.0/removable", "removable\n");
  put("sys/class/hwmon/hwmon1/name", "acpitz\n"); put("sys/class/hwmon/hwmon1/temp1_input", "36000\n");
  put("sys/class/hwmon/hwmon2/name", "BAT1\n");
  put("sys/class/hwmon/hwmon5/name", "coretemp\n");
  put("sys/class/hwmon/hwmon5/temp1_input", "41000\n"); put("sys/class/hwmon/hwmon5/temp1_label", "Package id 0\n"); put("sys/class/hwmon/hwmon5/temp1_crit", "100000\n");
  put("sys/class/hwmon/hwmon5/temp2_input", "39000\n"); put("sys/class/hwmon/hwmon5/temp2_label", "Core 0\n");
  put("sys/class/hwmon/hwmon5/temp3_input", "44000\n"); put("sys/class/hwmon/hwmon5/temp3_label", "Core 1\n");
  put("sys/class/thermal/thermal_zone0/type", "acpitz\n"); put("sys/class/thermal/thermal_zone0/temp", "36000\n");
  put("sys/class/thermal/thermal_zone1/type", "INT3400 Thermal\n"); put("sys/class/thermal/thermal_zone1/temp", "20000\n");
  put("sys/class/thermal/thermal_zone3/type", "SEN2\n"); put("sys/class/thermal/thermal_zone3/temp", "30050\n");
  const ec = "sys/devices/platform/msi-ec";
  put(`${ec}/available_fan_modes`, "auto\nbasic\nadvanced\n"); put(`${ec}/available_shift_modes`, "turbo\neco\ncomfort\nsport\n");
  put(`${ec}/cooler_boost`, "off\n"); put(`${ec}/fan_mode`, "auto\n"); put(`${ec}/shift_mode`, "turbo\n"); put(`${ec}/fw_version`, "17G3EMS1.108\n");
  put(`${ec}/cpu/realtime_temperature`, "34\n"); put(`${ec}/cpu/realtime_fan_speed`, "40\n"); put(`${ec}/gpu/realtime_temperature`, "33\n"); put(`${ec}/gpu/realtime_fan_speed`, "0\n");
  put("sys/bus/usb/devices/1-4/idVendor", "1532\n"); put("sys/bus/usb/devices/1-4/idProduct", "0f43\n");
}

function fakeEnv(): CareEnv {
  const base = realEnv(root);
  return {
    ...base, platform: "linux", helperInstalled: () => helperPresent,
    run: async (cmd) => (cmd === "nvidia-smi" ? { code: 0, out: nvidia } : { code: 127, out: "" }),
    helper: async (verb, args) => { helperCalls.push([verb, ...args]); return { code: helperExit, out: helperExit ? "helper said no" : "" }; },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "care-test-")); buildRoot();
  helperCalls = []; helperExit = 0; helperPresent = true; nvidia = NVIDIA;
  __resetSettingsForTests(); __resetCareForTests(); __resetPadForTests(); __setCareEnvForTests(fakeEnv());
});
afterEach(() => { __setCareEnvForTests(null); __setNowForTests(null); rmSync(root, { recursive: true, force: true }); });

test("the machine is a laptop with an eGPU, found from the chassis and the removable card", async () => {
  await sample();
  const o = overview();
  expect(o.machine.kind).toBe("laptop");
  expect(o.machine.egpu).toBe(true);
  expect(o.machine.summary).toBe("Laptop with an eGPU: 1 built-in graphics card, 1 external");
  expect(o.machine.name).toContain("GS75 Stealth");
  const gpus = o.devices.filter((d) => d.kind === "gpu");
  expect(gpus.map((g) => g.external)).toEqual([false, true]);
});

test("nvidia: temperature, fan, power, load; [N/A] is null; power limit comes from the card's own bounds", async () => {
  await sample();
  const o = overview();
  const val = (id: string) => o.sensors.find((s) => s.id === id)?.value;
  expect(val("nvidia.gpu1.temp")).toBe(25);
  expect(val("nvidia.gpu1.fan")).toBe(35);
  expect(val("nvidia.gpu0.fan")).toBeNull();
  expect(val("nvidia.gpu1.power")).toBe(17.61);
  const limit = o.controls.find((c) => c.id === "nvidia.gpu1.power_limit")!;
  expect([limit.min, limit.max, limit.automatic, limit.value]).toEqual([100, 240, 220, 220]);
  expect(o.controls.find((c) => c.id === "nvidia.gpu0.power_limit")).toBeUndefined();
});

test("hwmon: package and hottest core, the battery and the fake zone are skipped, thermal zones with no twin are kept", async () => {
  await sample();
  const ids = overview().sensors.map((s) => s.id);
  expect(ids).toContain("hwmon.coretemp.package");
  expect(overview().sensors.find((s) => s.id === "hwmon.coretemp.hottest_core")?.value).toBe(44);
  expect(overview().sensors.find((s) => s.id === "hwmon.coretemp.package")?.critical_at).toBe(100);
  expect(ids.some((i) => i.includes("BAT1"))).toBe(false);
  expect(ids.some((i) => i.includes("int3400"))).toBe(false);
  expect(ids).toContain("thermal.thermal-sen2");
  expect(ids.filter((i) => i.includes("acpitz")).length).toBe(1);
});

test("msi-ec: fans, temperatures and three controls with the laptop's own options", async () => {
  await sample();
  const o = overview();
  expect(o.sensors.find((s) => s.id === "msi-ec.cpu.fan")?.value).toBe(40);
  expect(o.sensors.find((s) => s.id === "msi-ec.cpu.temp")?.value).toBe(34);
  expect(o.controls.find((c) => c.id === "msi-ec.fan_mode")?.options.map((x) => x.value)).toEqual(["auto", "basic", "advanced"]);
  expect(o.controls.find((c) => c.id === "msi-ec.shift_mode")?.value).toBe("turbo");
});

test("razer pad: found on USB, one control, reads nothing without root", async () => {
  await sample();
  const pad = overview().controls.find((c) => c.id === "razer-pad.fan")!;
  expect(pad.automatic).toBe("auto");
  expect(pad.options.map((o) => o.value)).toEqual(["auto", "30", "50", "70", "100"]);
});

test("a machine with none of this reports an empty snapshot and no error", async () => {
  rmSync(root, { recursive: true, force: true }); root = mkdtempSync(join(tmpdir(), "care-test-"));
  nvidia = "";
  __setCareEnvForTests({ ...fakeEnv(), run: async () => ({ code: 127, out: "" }) });
  await sample();
  const o = overview();
  expect(o.sensors).toEqual([]); expect(o.controls).toEqual([]);
  expect(o.machine.egpu).toBe(false);
});

test("changes need the setting, a writable control and a value inside the bounds", async () => {
  await sample();
  await expect(setControl("msi-ec.fan_mode", "basic")).rejects.toMatchObject({ code: "not_allowed" });
  updateSettings({ "stack.care.management": true });
  await expect(setControl("msi-ec.fan_mode", "turbo")).rejects.toMatchObject({ code: "out_of_bounds" });
  await expect(setControl("nvidia.gpu1.power_limit", 300)).rejects.toMatchObject({ code: "out_of_bounds" });
  await expect(setControl("nvidia.gpu1.power_limit", 99)).rejects.toMatchObject({ code: "out_of_bounds" });
  await expect(setControl("nope", 1)).rejects.toMatchObject({ code: "unknown_control" });
  expect(helperCalls).toEqual([]);
  helperPresent = false;
  await sample();
  await expect(setControl("msi-ec.fan_mode", "basic")).rejects.toMatchObject({ code: "not_writable" });
  expect(helperCalls).toEqual([]);
});

test("a change goes through the helper, shows as held, and giving control back restores automatic", async () => {
  updateSettings({ "stack.care.management": true });
  await sample();
  await setControl("nvidia.gpu1.power_limit", 150);
  expect(helperCalls).toEqual([["gpu-power-limit", "1", "150"]]);
  expect(overview().controls.find((c) => c.id === "nvidia.gpu1.power_limit")?.held).not.toBeNull();
  await revertControl("nvidia.gpu1.power_limit");
  expect(helperCalls[1]).toEqual(["gpu-power-limit", "1", "220"]);
  expect(overview().controls.find((c) => c.id === "nvidia.gpu1.power_limit")?.held).toBeNull();
});

test("shift mode has no automatic value, so it goes back to what it was before the hold", async () => {
  updateSettings({ "stack.care.management": true });
  await sample();
  await setControl("msi-ec.shift_mode", "eco");
  await setControl("msi-ec.shift_mode", "sport");
  await revertControl("msi-ec.shift_mode");
  expect(helperCalls.map((c) => c.join(" "))).toEqual(["msi-ec shift_mode eco", "msi-ec shift_mode sport", "msi-ec shift_mode turbo"]);
});

test("a failed helper call is reported and nothing is held", async () => {
  updateSettings({ "stack.care.management": true });
  await sample();
  helperExit = 1;
  await expect(setControl("msi-ec.cooler_boost", "on")).rejects.toBeInstanceOf(CareError);
  expect(overview().controls.every((c) => c.held === null)).toBe(true);
});

test("the lease ends a hold by itself", async () => {
  updateSettings({ "stack.care.management": true, "stack.care.lease_minutes": 5 });
  let t = 1_000_000; __setNowForTests(() => t);
  await sample();
  await setControl("msi-ec.fan_mode", "advanced");
  t += 4 * 60_000; await sample();
  expect(overview().controls.find((c) => c.id === "msi-ec.fan_mode")?.held).not.toBeNull();
  t += 2 * 60_000; await sample();
  expect(helperCalls.at(-1)).toEqual(["msi-ec", "fan_mode", "auto"]);
  expect(overview().controls.find((c) => c.id === "msi-ec.fan_mode")?.held).toBeNull();
});

test("a critical temperature gives every hold back at once", async () => {
  updateSettings({ "stack.care.management": true });
  await sample();
  await setControl("razer-pad.fan", "30");
  await setControl("msi-ec.fan_mode", "basic");
  put("sys/devices/platform/msi-ec/cpu/realtime_temperature", "96\n");
  await sample();
  expect(overview().alerts.some((a) => a.level === "critical" && a.sensor_id === "msi-ec.cpu.temp")).toBe(true);
  expect(helperCalls.map((c) => c.join(" "))).toContain("pad auto");
  expect(helperCalls.map((c) => c.join(" "))).toContain("msi-ec fan_mode auto");
  expect(overview().controls.every((c) => c.held === null)).toBe(true);
});

test("revertAll at stop gives back everything", async () => {
  updateSettings({ "stack.care.management": true });
  await sample();
  await setControl("msi-ec.cooler_boost", "on");
  expect(await revertAll("test")).toBe(0);
  expect(helperCalls.at(-1)).toEqual(["msi-ec", "cooler_boost", "off"]);
});

test("history keeps readings per sensor", async () => {
  let t = 5_000_000; __setNowForTests(() => t);
  await sample(); t += 10_000; await sample();
  expect(sensorHistory("msi-ec.cpu.temp", 60)?.length).toBe(2);
  expect(sensorHistory("nope", 60)).toBeNull();
});

test("routes: snapshot, history, alerts, and the refusal codes", async () => {
  const get = await app.request("/stack/v1/care");
  expect(get.status).toBe(200);
  expect(((await get.json()) as { machine: { kind: string } }).machine.kind).toBe("laptop");
  expect((await app.request("/stack/v1/care/history?sensor=msi-ec.cpu.temp")).status).toBe(200);
  expect((await app.request("/stack/v1/care/history?sensor=none")).status).toBe(404);
  expect((await app.request("/stack/v1/care/alerts")).status).toBe(200);
  const put = (id: string, value: unknown) => app.request(`/stack/v1/care/controls/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }) });
  expect((await put("msi-ec.fan_mode", "basic")).status).toBe(403);
  updateSettings({ "stack.care.management": true });
  expect((await put("msi-ec.fan_mode", "bogus")).status).toBe(400);
  expect((await put("nope", "x")).status).toBe(404);
  expect((await put("msi-ec.fan_mode", "basic")).status).toBe(200);
  expect((await app.request("/stack/v1/care/controls/msi-ec.fan_mode", { method: "DELETE" })).status).toBe(200);
});

test("a provider that finds nothing says why in plain words, on Linux and on a Mac", async () => {
  rmSync(root, { recursive: true, force: true }); root = mkdtempSync(join(tmpdir(), "care-test-"));
  nvidia = "";
  __setCareEnvForTests({ ...fakeEnv(), platform: "darwin", run: async (cmd) => (cmd === "sysctl" ? { code: 0, out: "Mac15,8\n" } : { code: 127, out: "" }) });
  await sample();
  const o = overview();
  expect(o.machine.kind).toBe("mac");
  expect(o.unavailable.map((u) => u.provider)).toEqual(["nvidia", "hwmon", "msi-ec", "razer-pad"]);
  expect(o.unavailable.find((u) => u.provider === "hwmon")?.reason).toContain("without administrator rights");
  expect(o.sensors).toEqual([]);
});
