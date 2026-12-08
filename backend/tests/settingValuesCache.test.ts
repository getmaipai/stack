// The live Stack sat near 100% CPU: settingValues() rebuilt and zod-parsed every declared setting (about 3 ms) on each call, and selectedModel,
// processRoleFor and the status reads call it all day. The answer is kept until any setting write, and for at most one second otherwise.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { __resetSettingsForTests, settingValues, updateSettings } from "@/settings";

beforeEach(() => __resetSettingsForTests());
afterEach(() => __resetSettingsForTests());

test("500 reads cost under 100 ms in all", () => {
  const started = performance.now();
  for (let i = 0; i < 500; i++) settingValues();
  expect(performance.now() - started).toBeLessThan(100);
});

test("a setting write shows in the very next read", () => {
  const before = settingValues()["stack.roles.tts.enabled"];
  updateSettings({ "stack.roles.tts.enabled": !before });
  expect(settingValues()["stack.roles.tts.enabled"]).toBe(!before);
  __resetSettingsForTests();
  expect(settingValues()["stack.roles.tts.enabled"]).toBe(before);
});
