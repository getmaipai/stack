import { beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { __resetSettingsForTests, applyPendingSettings, configuredRoleSlots, engineSettingValues, gpuLayersFor, readSettings, roleSlots, SETTINGS, settingValues, updateSettings } from "@/settings";
import { getGovernorStatus, __setGovernorTuningForTestsOnly } from "@/lib/governor";

beforeEach(() => __resetSettingsForTests());

test("every setting is declared once, in the spec's StackSetting shape, with a section, a level and a default", () => {
  const keys = SETTINGS.map((setting) => setting.key);
  expect(new Set(keys).size).toBe(keys.length);
  for (const setting of readSettings()) {
    expect(["basic", "advanced", "expert"]).toContain(setting.level);
    expect(typeof setting.section?.id).toBe("string");
    expect(setting.default).not.toBeUndefined();
    expect(setting.lives_in).toBe("stack");
    expect(setting.key).toMatch(/^stack(\.[a-z][a-z0-9_]*)+$/);
  }
  expect(keys).toEqual(expect.arrayContaining(["stack.memory.budget_percent", "stack.updates.enabled", "stack.runtime.port", "stack.engines.llama_server.context_length", "stack.engines.chat.host_url", "stack.engines.tts.host_url"]));
});

test("a live key applies at once and reaches the module that consumes it", () => {
  updateSettings({ "stack.memory.budget_percent": 50 });
  expect(settingValues()["stack.memory.budget_percent"]).toBe(50);
  __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * 1_073_741_824, freeMemoryBytes: 128 * 1_073_741_824 });
  expect(getGovernorStatus().capBytes).toBe(56 * 1_073_741_824);
});

test("role slots override global slots, zero inherits, and zero global means auto", () => {
  expect(roleSlots("chat")).toBe(1);
  expect(configuredRoleSlots("chat")).toBeNull();
  updateSettings({ "stack.engines.llama_server.slots": 4 }); applyPendingSettings();
  expect(roleSlots("chat")).toBe(4);
  updateSettings({ "stack.roles.chat.slots": 3 }); applyPendingSettings();
  expect(roleSlots("chat")).toBe(3);
  updateSettings({ "stack.roles.chat.slots": 0 }); applyPendingSettings();
  expect(roleSlots("chat")).toBe(4);
  updateSettings({ "stack.engines.llama_server.slots": 0 }); applyPendingSettings();
  expect(configuredRoleSlots("chat")).toBeNull();
});

test("slot auto rule settings have the declared range and restart behavior", () => {
  expect(readSettings().find((setting) => setting.key === "stack.engines.llama_server.slot_negligible_percent")).toMatchObject({ default: 10, needs_restart: true, level: "advanced" });
  expect(readSettings().find((setting) => setting.key === "stack.engines.llama_server.auto_slots_max")).toMatchObject({ default: 8, needs_restart: true, level: "advanced" });
  expect(() => updateSettings({ "stack.engines.llama_server.slot_negligible_percent": 0 })).toThrow();
});

test("a restart key stays pending until applied, and a value equal to the one in effect clears it", () => {
  updateSettings({ "stack.engines.llama_server.context_length": 8192 });
  const record = readSettings().find((setting) => setting.key === "stack.engines.llama_server.context_length")!;
  expect(record.in_effect).toBe(0);
  expect(record.pending).toBe(8192);
  expect(engineSettingValues("engines.llama_server").context_length).toBe(0);
  applyPendingSettings();
  expect(engineSettingValues("engines.llama_server").context_length).toBe(8192);
  updateSettings({ "stack.engines.llama_server.context_length": 8192 });
  expect(readSettings().find((setting) => setting.key === "stack.engines.llama_server.context_length")!.pending).toBeNull();
});

test("an unknown key or an out-of-range value is refused, and the route says so", async () => {
  expect(() => updateSettings({ theme: "dark" })).toThrow(/Unknown Stack setting/);
  expect(() => updateSettings({ "stack.runtime.port": 70_000 })).toThrow();
  const response = await app.request("/stack/v1/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ lanAccess: true }) });
  expect(response.status).toBe(400);
  const listed = await app.request("/stack/v1/settings");
  const body = await listed.json() as { sections: unknown[]; settings: Array<{ key: string; in_effect: unknown; pending: unknown }> };
  expect(body.sections.length).toBeGreaterThan(0);
  expect(body.settings.find((setting) => setting.key === "stack.updates.enabled")).toMatchObject({ in_effect: false, pending: null });
});

test("a value stored under a pre-spec key name is renamed once, never orphaned", async () => {
  const { db } = await import("@/db");
  const { meta } = await import("@/db/schema");
  const { migrateRenamedSettingKeys } = await import("@/settings");
  db.insert(meta).values({ key: "settings.engines.chat.hostUrl.inEffect", value: JSON.stringify("http://127.0.0.1:9999") }).run();
  db.insert(meta).values({ key: "settings.port.pending", value: "8790" }).run();
  expect(migrateRenamedSettingKeys()).toBe(2);
  expect(settingValues()["stack.engines.chat.host_url"]).toBe("http://127.0.0.1:9999");
  expect(readSettings().find((setting) => setting.key === "stack.runtime.port")!.pending).toBe(8790);
  expect(migrateRenamedSettingKeys()).toBe(0);
});

test("each llama-server role declares where it runs once, defaulting to all layers on the accelerator, and embed can move to the processor", () => {
  for (const role of ["chat", "embed", "vision"]) {
    const record = readSettings().find((setting) => setting.key === `stack.engines.${role}.gpu_layers`)!;
    expect(record).toMatchObject({ default: "all", in_effect: "all", needs_restart: true, selector: "select" });
    expect(record.label.length).toBeGreaterThan(0);
    expect((record.help ?? "").length).toBeGreaterThan(0);
    expect(gpuLayersFor(role)).toBe("all");
  }
  updateSettings({ "stack.engines.embed.gpu_layers": "0" });
  expect(gpuLayersFor("embed")).toBe("all");
  applyPendingSettings();
  expect(gpuLayersFor("embed")).toBe(0);
  expect(gpuLayersFor("chat")).toBe("all");
  expect(gpuLayersFor("stt")).toBe("all");
  expect(() => updateSettings({ "stack.engines.embed.gpu_layers": "2" })).toThrow();
});
