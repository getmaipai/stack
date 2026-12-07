import { expect, test } from "bun:test";
import { splashArgs } from "@/lib/engineArgs";
import { SPLASH_DEFAULT_LANES, requestedLanes, splashLanePlan } from "@/lib/splash";
import { STACK_CHAT_QWEN4_HERETIC_DRAFT, STACK_CHAT_QWEN4_HERETIC_MODEL } from "@/lib/modelCatalog";

const GIB = 1_073_741_824;
// The Qwen4 35B as Splash 1.7.7 measured it on the Studio (2026-12-06): resident weights 26.2 GB, draft 0.8 GB, int8 KV 11,040 bytes a token.
const qwen4 = { weightsBytes: STACK_CHAT_QWEN4_HERETIC_MODEL.download!.approx_bytes - 10_000_000_000, draftBytes: STACK_CHAT_QWEN4_HERETIC_DRAFT.download!.approx_bytes, kvBytesPerToken: STACK_CHAT_QWEN4_HERETIC_MODEL.launch!.kvBytesPerToken };

test("total context is lanes x the per-lane window, so adding a lane never shrinks anyone's window", () => {
  for (const lanes of [1, 2, 3, 4, 6, 8]) {
    const plan = splashLanePlan({ ...qwen4, lanes, windowTokens: 262_144, budgetBytes: null });
    expect(plan.lanes).toBe(lanes);
    expect(plan.windowTokens).toBe(262_144);
    expect(plan.poolTokens).toBe(lanes * 262_144);
    expect(plan.note).toBeNull();
  }
  // The memory the pool costs grows by exactly one lane's window of KV per extra lane (262,144 tokens x 11,040 bytes = 2.7 GiB).
  const one = splashLanePlan({ ...qwen4, lanes: 1, windowTokens: 262_144, budgetBytes: null }).needBytes;
  const two = splashLanePlan({ ...qwen4, lanes: 2, windowTokens: 262_144, budgetBytes: null }).needBytes;
  expect(two - one).toBe(262_144 * 11_040);
});

test("the live default is four lanes of 262,144 tokens, which fit the 41 GiB the Stack gives the chat engine", () => {
  expect(requestedLanes(undefined)).toBe(SPLASH_DEFAULT_LANES);
  expect(requestedLanes(0)).toBe(4); expect(requestedLanes(3)).toBe(3); expect(requestedLanes(99)).toBe(8);
  const plan = splashLanePlan({ ...qwen4, lanes: 4, windowTokens: 262_144, budgetBytes: 41 * GIB });
  expect(plan).toMatchObject({ lanes: 4, windowTokens: 262_144, poolTokens: 1_048_576, note: null });
});

test("memory guard: lanes come down before the window does, and the role says so", () => {
  const roomFor = (lanes: number) => splashLanePlan({ ...qwen4, lanes, windowTokens: 262_144, budgetBytes: null }).needBytes;
  const plan = splashLanePlan({ ...qwen4, lanes: 4, windowTokens: 262_144, budgetBytes: roomFor(2) + 1 });
  expect(plan.lanes).toBe(2);
  expect(plan.windowTokens).toBe(262_144);
  expect(plan.poolTokens).toBe(2 * 262_144);
  expect(plan.note).toContain("2 requests at once instead of 4");
});

test("memory guard: the window only comes down when even one lane does not fit, never below the floor", () => {
  const oneLane = splashLanePlan({ ...qwen4, lanes: 1, windowTokens: 262_144, budgetBytes: null }).needBytes;
  const plan = splashLanePlan({ ...qwen4, lanes: 4, windowTokens: 262_144, budgetBytes: oneLane - 20 * 1024 * 11_040 });
  expect(plan.lanes).toBe(1);
  expect(plan.windowTokens).toBeLessThan(262_144);
  expect(plan.windowTokens % 1024).toBe(0);
  expect(plan.windowTokens).toBeGreaterThanOrEqual(32_768);
  expect(plan.note).toContain("one request at a time");
  const tiny = splashLanePlan({ ...qwen4, lanes: 4, windowTokens: 262_144, budgetBytes: 1 });
  expect(tiny.lanes).toBe(1); expect(tiny.windowTokens).toBe(32_768);
});

test("the engine is told its lane count, and the Qwen4 row declares the model's own window", () => {
  const args = splashArgs({ model: "m", revision: "r", port: 1, servedModelName: "m", thinkingBudgetTokens: 2000, contextLength: 262_144, maxConcurrentRequests: 4 });
  const at = args.indexOf("--max-concurrent-requests");
  expect(args.slice(at, at + 2)).toEqual(["--max-concurrent-requests", "4"]);
  expect(splashArgs({ model: "m", revision: "r", port: 1, servedModelName: "m", thinkingBudgetTokens: 2000, contextLength: 1 })).not.toContain("--max-concurrent-requests");
  expect(STACK_CHAT_QWEN4_HERETIC_MODEL.launch).toMatchObject({ contextLength: 262_144, kvBytesPerToken: 11_040 });
});
