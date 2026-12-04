// Home's coding mode (the lease Max chat uses) loads Flash Next when it and its draft are installed, and the everyday coding pair (Qwen3.8 27B and its draft) when they are not. Ornith was retired 2026-11-21.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ENGINE_READY_MARKER, SPLASH_PIN } from "@/lib/engineCatalog";
import { engineDir } from "@/lib/engineInstall";
import { STACK_CHAT_QWEN38_FLASH_NEXT_DRAFT as DRAFT, STACK_CHAT_QWEN38_FLASH_NEXT_MODEL as FLASH, STACK_CODING_DRAFT_MODEL as CODING_DRAFT, STACK_CODING_MODEL as CODING } from "@/lib/modelCatalog";
import { clearModelsForTests, upsertModel, type CatalogModelLike } from "@/lib/modelStore";
import { codingModeHeavy, splashRoot } from "@/lib/splashStore";
import { currentHomeMode, homeModeView, initializeHomeMode, switchHomeMode } from "@/lib/homeMode";
import { homeModeRestore, setupHomeModeRuntime } from "@/lib/homeModeRuntime";
import { app } from "@/app";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly } from "@/lib/governor";
import { __setAppleChipForTests, __resetAppleChipForTests } from "@/lib/hardware";
import { __resetHealthForTests } from "@/lib/health";
import { __resetSettingsForTests } from "@/settings";
import { __resetChoicesForTests, withPick, writePicks } from "@/lib/choicesStore";
import { launchPlan, resetSupervisorForTests, scriptedProcess, selectedModel, selectableModels, setCodingMachineFacts, setMachineTier, setSupervisorFactoryForTests } from "@/lib/supervisor";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { eq } from "drizzle-orm";

const GIB = 1_073_741_824;

function sparse(path: string, size: number) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ""); truncateSync(path, size); }
function installPin(pin: CatalogModelLike) {
  const modelPath = join(splashRoot(), "fixture", pin.id);
  for (const file of pin.download!.files ?? []) sparse(join(modelPath, file.path), file.bytes);
  upsertModel({ id: pin.id, roles: [pin.role], source: "catalog", provenance: { repo: pin.repo }, revision: pin.revision!, sha256: pin.download!.sha256, licence: pin.license!, verifiedAt: new Date().toISOString(), sizeBytes: pin.download!.approx_bytes, modelPath, engineRequirements: { engine: pin.engine, ...(pin.component ? { component: pin.component } : {}), ...(pin.launch ? { launch: pin.launch } : {}) } } as never);
}
function installSplashEngine() {
  const dir = engineDir(SPLASH_PIN);
  mkdirSync(join(dir, "engine"), { recursive: true });
  writeFileSync(join(dir, "engine", "splash"), "");
  writeFileSync(join(dir, ENGINE_READY_MARKER), "now");
}
const okClient = { baseUrl: "scripted://coding", health: async () => true, request: async () => ({ status: 200, body: { choices: [{ message: { content: "ready", tool_calls: [{ id: "1" }] } }] } }) };
const wipe = () => { db.delete(meta).where(eq(meta.key, "coding.home_mode.self_test")).run(); db.delete(meta).where(eq(meta.key, "coding.home_mode.failure")).run(); };

beforeEach(() => {
  __resetHealthForTests(); __resetGovernorForTests(); __resetSettingsForTests(); clearModelsForTests(); wipe();
  setMachineTier("p128"); setCodingMachineFacts({ platform: "darwin", arch: "arm64", chipGeneration: 5, chipName: "Apple M5 Max", memoryGb: 128, osVersion: "26.4" }); __setAppleChipForTests({ generation: 5, name: "Apple M5 Max" });
  __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GIB, freeMemoryBytes: 110 * GIB, tier: "p128" });
  installSplashEngine();
});
afterEach(() => {
  __resetChoicesForTests();
  setSupervisorFactoryForTests(null); setMachineTier(null); setCodingMachineFacts(null); __resetAppleChipForTests(); initializeHomeMode("normal"); wipe();
  rmSync(join(engineDir(SPLASH_PIN), ".."), { recursive: true, force: true });
  rmSync(splashRoot(), { recursive: true, force: true });
  clearModelsForTests(); __resetSettingsForTests(); __resetGovernorForTests();
});

test("the mode's big model is Flash Next only when it and its draft are both installed; otherwise the 27B pair", () => {
  expect(codingModeHeavy()).toEqual({ pin: CODING, draftPin: CODING_DRAFT });
  installPin(FLASH);
  expect(codingModeHeavy().pin.id).toBe(CODING.id);
  installPin(DRAFT);
  expect(codingModeHeavy()).toEqual({ pin: FLASH, draftPin: DRAFT });
  expect(FLASH.modeVerdict).toBe("offer_with_limits");
});

test("with Flash Next installed, the mode checks pass on its pieces and its own memory plan (about 74 GB at the pinned 32K), and a switch starts it for coding", async () => {
  installPin(FLASH); installPin(DRAFT);
  await setupHomeModeRuntime("normal");
  const view = homeModeView();
  expect(view.checks).toMatchObject({ pieces: true, bench: true, engine: true, hardware: true });
  expect(view.memory.plan_bytes).toBeGreaterThan(70_000_000_000);
  expect(view.memory.plan_bytes).toBeLessThan(80_000_000_000);
  const started: Array<[string, string | undefined]> = [];
  setSupervisorFactoryForTests(async (role, modelId) => { started.push([role, modelId]); return scriptedProcess(role, { modelId: modelId ?? role, client: okClient }); });
  await switchHomeMode("coding");
  expect(currentHomeMode()).toBe("coding");
  expect(started.find(([role]) => role === "coding")).toEqual(["coding", FLASH.id]);
  expect(started.some(([, id]) => id === CODING.id)).toBe(false);
  expect(selectedModel("coding")?.id).toBe(FLASH.id);
  expect(selectedModel("chat")?.id).toBe(FLASH.id);
  expect(selectableModels("chat")).toEqual([{ id: FLASH.id, name: FLASH.id }]);
});

test("without Flash Next installed, the mode's pick is the 27B, the mode is not offered with a plain reason, and a persisted coding mode restores to Normal without failing start-up", async () => {
  installPin(CODING); installPin(CODING_DRAFT);
  const started = performance.now();
  await setupHomeModeRuntime("coding");
  await homeModeRestore();
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(currentHomeMode()).toBe("normal");
  expect(homeModeView().available).toBe(false);
  expect(homeModeView().reason).toMatch(/Flash Next/);
  expect(homeModeView().reason).not.toMatch(/ornith/i);
  await expect(switchHomeMode("coding")).rejects.toMatchObject({ name: "HomeModeError" });
  expect(codingModeHeavy().pin.id).toBe(CODING.id);
});

test("a Flash Next that does not start returns to the residents and stays in Normal mode", async () => {
  installPin(FLASH); installPin(DRAFT);
  await setupHomeModeRuntime("normal");
  const started: string[] = [];
  setSupervisorFactoryForTests(async (role, modelId) => {
    started.push(role);
    if (role === "coding") throw new Error("Splash did not start.");
    return scriptedProcess(role, { modelId: modelId ?? role, client: okClient });
  });
  await expect(switchHomeMode("coding")).rejects.toMatchObject({ name: "HomeModeError" });
  expect(currentHomeMode()).toBe("normal");
  expect(started).toContain("chat");
  expect(selectedModel("coding")?.id).not.toBe(FLASH.id);
});

test("the coding launch uses the Max chat window setting (default 262,144), never below Flash Next's 32K pin", async () => {
  // The everyday coding pair is installed on every hub; it is what makes Splash the coding engine.
  installPin(FLASH); installPin(DRAFT); installPin(CODING); installPin(CODING_DRAFT);
  const { getModel } = await import("@/lib/modelStore");
  const plan = await launchPlan("coding", getModel(FLASH.id)!, 8812);
  expect(plan.contextLength).toBe(262_144);
  expect(plan.command[plan.command.indexOf("--max-context") + 1]).toBe("262144");
  expect(plan.command).toContain("--model-dir");
});

// STACK-START-01: the daemon awaited the restore of a persisted coding mode before it listened, so /healthz was silent for the minutes the
// large model took to load, Home's installer gave up after 20 s and rolled the update back. The restore now runs in the background.
test("a persisted coding mode restores in the background: setup returns at once, /healthz and the mode route answer while it loads, and a request for chat gets the honest mode-change answer", async () => {
  installPin(FLASH); installPin(DRAFT);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setSupervisorFactoryForTests(async (role, modelId) => {
    if (role === "coding") await gate;
    return scriptedProcess(role, { modelId: modelId ?? role, client: okClient });
  });
  const returned = await Promise.race([setupHomeModeRuntime("coding").then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000))]);
  expect(returned).toBe(true);
  expect(homeModeRestore()).not.toBeNull();
  const health = await app.request("/healthz");
  expect(health.status).toBe(200);
  const view = await (await app.request("/stack/v1/coding/mode")).json() as { mode: string; target: string; state: string };
  expect(view).toMatchObject({ mode: "normal", target: "coding", state: "switching" });
  const chat = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }) });
  expect(chat.status).toBe(503);
  expect(JSON.stringify(await chat.json())).toContain("changing modes");
  release();
  await homeModeRestore();
  expect(currentHomeMode()).toBe("coding");
  expect(homeModeView().state).toBe("stable");
});

test("a persisted coding mode that cannot be restored still falls back to Normal, in the background", async () => {
  // Nothing installed: the mode is unavailable.
  await setupHomeModeRuntime("coding");
  await homeModeRestore();
  expect(currentHomeMode()).toBe("normal");
  expect(homeModeView().state).toBe("failed");
});

// docs/dev/choices.md, "What runs": the household's Max chat pick is the model coding mode starts.
test("the Max chat pick chooses the mode's big model: the 27B pair beats an installed Flash Next, and a pick that is not ready leaves the old rule", () => {
  installPin(FLASH); installPin(DRAFT);
  expect(codingModeHeavy().pin.id).toBe(FLASH.id);
  writePicks(withPick({}, "p128", "chat", "max", { model: CODING.id }));
  // The pair is not installed yet: a pick of it cannot start, so Flash Next keeps answering.
  expect(codingModeHeavy().pin.id).toBe(FLASH.id);
  installPin(CODING); installPin(CODING_DRAFT);
  expect(codingModeHeavy()).toEqual({ pin: CODING, draftPin: CODING_DRAFT });
  writePicks(withPick({}, "p128", "chat", "max", { model: FLASH.id }));
  expect(codingModeHeavy().pin.id).toBe(FLASH.id);
});

// STACK-START-01 with picks stored: the resolver reads two small rows and probes nothing, so the Stack still listens first.
test("with picks stored, a persisted coding mode still restores in the background and the Stack answers while it loads", async () => {
  installPin(FLASH); installPin(DRAFT);
  writePicks(withPick(withPick({}, "p128", "chat", "max", { model: FLASH.id }), "p128", "chat", "standard", { model: "qwen3-8b-instruct-q4-k-m" }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setSupervisorFactoryForTests(async (role, modelId) => {
    if (role === "coding") await gate;
    return scriptedProcess(role, { modelId: modelId ?? role, client: okClient });
  });
  const started = performance.now();
  const returned = await Promise.race([setupHomeModeRuntime("coding").then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000))]);
  expect(returned).toBe(true);
  expect(performance.now() - started).toBeLessThan(1_000);
  expect((await app.request("/healthz")).status).toBe(200);
  release();
  await homeModeRestore();
  expect(currentHomeMode()).toBe("coding");
});
