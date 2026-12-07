import { expect, test } from "bun:test";
import { splashArgs } from "@/lib/engineArgs";
import { STACK_CHAT_QWEN4_HERETIC_DRAFT, STACK_CHAT_QWEN4_HERETIC_MODEL, STACK_MODELS, SPLASH_LOCAL_CHAT_MODELS } from "@/lib/modelCatalog";

test("the Qwen4 Heretic v2 pin is the two-part Q4_K_XL GGUF with the RadixArk draft, pinned by size and sha256", () => {
  const files = STACK_CHAT_QWEN4_HERETIC_MODEL.download!.files!;
  expect(files.map((file) => file.bytes)).toEqual([24_719_106_144, 11_520_258_240]);
  expect(STACK_CHAT_QWEN4_HERETIC_MODEL.download!.approx_bytes).toBe(36_239_364_384);
  expect(files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256))).toBe(true);
  expect(STACK_CHAT_QWEN4_HERETIC_MODEL.companions).toEqual([STACK_CHAT_QWEN4_HERETIC_DRAFT.id]);
  expect(STACK_CHAT_QWEN4_HERETIC_DRAFT.download!.files!.map((file) => file.path)).toEqual(["config.json", "model.safetensors"]);
  expect(STACK_MODELS).toContain(STACK_CHAT_QWEN4_HERETIC_MODEL);
  expect(SPLASH_LOCAL_CHAT_MODELS.some((entry) => entry.pin === STACK_CHAT_QWEN4_HERETIC_MODEL)).toBe(true);
});

test("the model's own --ple-memory flag reaches the Splash launch, ahead of --no-webui", () => {
  const args = splashArgs({ model: "m", revision: "r", port: 1, servedModelName: "m", thinkingBudgetTokens: 2000, contextLength: 65_536, extraArgs: STACK_CHAT_QWEN4_HERETIC_MODEL.launch!.extraEngineArgs });
  const at = args.indexOf("--ple-memory");
  expect(args.slice(at, at + 2)).toEqual(["--ple-memory", "2G"]);
  expect(at).toBeLessThan(args.indexOf("--no-webui"));
  expect(splashArgs({ model: "m", revision: "r", port: 1, servedModelName: "m", thinkingBudgetTokens: 2000, contextLength: 65_536 })).not.toContain("--ple-memory");
});
