// CODER-ON-CHAT-01 (owner decision 2026-12, data-scratch/splash-eval/DECISION.md): when the resident chat model declares `launch.servesCoding`
// (Qwen4 Heretic v2, four lanes of 262,144), a coding request is one more lane on the chat process: no second engine, no coding-mode swap to the 177B.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { STACK_CHAT_QWEN4_HERETIC_MODEL } from "@/lib/modelCatalog";
import { clearModelsForTests, upsertModel } from "@/lib/modelStore";
import { chatEngine, codingEngineName, codingServedModel, codingRidesChat, processRoleFor, requestRole, resetSupervisorForTests, scriptedProcess, setMachineTier, setSupervisorFactoryForTests } from "@/lib/supervisor";
import { __resetSettingsForTests } from "@/settings";

const verified = { source: "catalog" as const, provenance: {}, revision: "r", sha256: "a".repeat(64), licence: "Apache-2.0", verifiedAt: new Date().toISOString(), modelPath: "/tmp/never-opened/m.gguf" };
beforeEach(() => { __resetSettingsForTests(); clearModelsForTests(); });
afterEach(() => { resetSupervisorForTests(); clearModelsForTests(); __resetSettingsForTests(); });

test("the Qwen4 catalog row declares that it serves coding lanes", () => {
  expect((STACK_CHAT_QWEN4_HERETIC_MODEL.launch as { servesCoding?: boolean }).servesCoding).toBe(true);
});

test("the 177B catalog row never declares it: it stays an explicit pick", async () => {
  const { STACK_CHAT_QWEN38_FLASH_NEXT_MODEL } = await import("@/lib/modelCatalog");
  expect((STACK_CHAT_QWEN38_FLASH_NEXT_MODEL.launch as { servesCoding?: boolean }).servesCoding).toBeUndefined();
});

test("coding is served by the chat process when the chat model serves coding", () => {
  upsertModel({ id: "qwen4-x", roles: ["chat"], ...verified, engineRequirements: { launch: { servesCoding: true } } } as never);
  expect(codingRidesChat()).toBe(true);
  expect(processRoleFor("coding")).toBe("chat");
  expect(codingEngineName()).toBe(chatEngine());
});

test("a chat model that does not declare it leaves coding on its own process", () => {
  upsertModel({ id: "chat-a", roles: ["chat"], ...verified } as never);
  expect(codingRidesChat()).toBe(false);
  expect(processRoleFor("coding")).toBe("coding");
});

test("a coding request starts no coding process and no second engine: only the chat process answers", async () => {
  const started: string[] = [];
  setMachineTier("p128");
  setSupervisorFactoryForTests(async (role) => { started.push(role); return scriptedProcess(role); });
  upsertModel({ id: "qwen4-x", roles: ["chat"], ...verified, sizeBytes: 1_000_000, engineRequirements: { launch: { servesCoding: true } } } as never);
  const reply = await requestRole("coding", "/v1/chat/completions", { model: "coding", messages: [{ role: "user", content: "hi" }] });
  expect(reply.status).toBe(200);
  expect(started).toEqual(["chat"]);
  setMachineTier(null); setSupervisorFactoryForTests(null);
});

test("the coding model list says the lane is chat's, so Home takes no lease", () => {
  upsertModel({ id: "qwen4-x", roles: ["chat"], ...verified, engineRequirements: { launch: { servesCoding: true } } } as never);
  expect(codingServedModel()).toMatchObject({ id: "qwen4-x", shares_chat: true });
});

test("processRoleFor is cheap on the hot path: 200 calls with 40 installed models cost under 50 ms in all (the live Stack spun at 100% CPU when each call re-read the model list)", () => {
  for (let i = 0; i < 40; i++) upsertModel({ id: `chat-${i}`, roles: ["chat"], ...verified } as never);
  upsertModel({ id: "qwen4-x", roles: ["chat"], ...verified, engineRequirements: { launch: { servesCoding: true } } } as never);
  const started = performance.now();
  for (let i = 0; i < 200; i++) processRoleFor("coding");
  expect(performance.now() - started).toBeLessThan(50);
});

test("the cached answer follows a model change within a second", async () => {
  upsertModel({ id: "chat-a", roles: ["chat"], ...verified } as never);
  expect(codingRidesChat()).toBe(false);
  clearModelsForTests();
  upsertModel({ id: "qwen4-x", roles: ["chat"], ...verified, engineRequirements: { launch: { servesCoding: true } } } as never);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(codingRidesChat()).toBe(true);
});
