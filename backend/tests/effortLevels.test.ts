import { describe, expect, test } from "bun:test";
import { applyEffortLevel, listedEffortLevels } from "@/lib/effortLevels";
import { defaultThinkingOff } from "@/lib/codingWire";
import { SplashChatClient } from "@/lib/supervisor";
import { SPLASH_EFFORT_LEVELS } from "@/lib/splash";

const ask = { messages: [{ role: "user", content: "hi" }] };

describe("PREP-52 effort levels", () => {
  test("max sets budget, effort, thinking on, room for an answer, and drops the level key", () => {
    const out = applyEffortLevel({ ...ask, level: "max", max_tokens: 100, chat_template_kwargs: { keep: 1 } }, SPLASH_EFFORT_LEVELS);
    expect(out).toEqual({ ...ask, max_tokens: 17408, thinking_budget_tokens: 16384, reasoning_effort: "xhigh", chat_template_kwargs: { keep: 1, enable_thinking: true } });
  });

  test("no level or an unknown one changes nothing else", () => {
    expect(applyEffortLevel({ ...ask, max_tokens: 5 }, SPLASH_EFFORT_LEVELS)).toEqual({ ...ask, max_tokens: 5 });
    expect(applyEffortLevel({ ...ask, level: "huge" }, SPLASH_EFFORT_LEVELS)).toEqual(ask);
  });

  test("thinking turned off by the caller stays off", () => {
    for (const off of [{ chat_template_kwargs: { enable_thinking: false } }, { reasoning_effort: "none" }, { thinking: { type: "disabled" } }]) {
      expect(applyEffortLevel({ ...ask, ...off, level: "boost" }, SPLASH_EFFORT_LEVELS)).toEqual({ ...ask, ...off });
    }
  });

  test("a small window and an admin ceiling shrink the budget", () => {
    expect(applyEffortLevel({ level: "max" }, SPLASH_EFFORT_LEVELS, { contextLength: 32768 }).thinking_budget_tokens).toBe(8192);
    expect(applyEffortLevel({ level: "max" }, SPLASH_EFFORT_LEVELS, { adminCeiling: 4000 }).thinking_budget_tokens).toBe(4000);
    expect(applyEffortLevel({ level: "max" }, SPLASH_EFFORT_LEVELS).max_tokens).toBeUndefined();
  });

  test("the messages and responses wires get their own fields", () => {
    const messages = applyEffortLevel({ level: "boost", max_tokens: 1 }, SPLASH_EFFORT_LEVELS, { path: "/v1/messages" });
    expect(messages.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
    expect(messages.output_config).toEqual({ effort: "high" });
    expect(messages.max_tokens).toBe(9216);
    const responses = applyEffortLevel({ level: "boost", max_output_tokens: 1 }, SPLASH_EFFORT_LEVELS, { path: "/v1/responses" });
    expect(responses.reasoning).toEqual({ effort: "high" });
    expect(responses.max_output_tokens).toBe(9216);
  });

  test("a level counts as asking to think", () => {
    expect(defaultThinkingOff({ ...ask, level: "boost" }).chat_template_kwargs).toBeUndefined();
  });

  test("the final engine body: a level wins over the pinned sampling and the 2000 clamp, and no level is as before", async () => {
    const sent: Record<string, unknown>[] = [];
    const inner = { baseUrl: "http://127.0.0.1:1", request: async (_p: string, body: Record<string, unknown>) => { sent.push(body); return { status: 200, body: {} }; }, health: async () => true };
    const client = new SplashChatClient(inner, "served", { reasoning_effort: "medium", thinking_budget_ceiling: 2000 }, { contextLength: 262144 });
    await client.request("/v1/chat/completions", { ...ask, level: "max" });
    await client.request("/v1/chat/completions", { ...ask });
    expect(sent[0]).toMatchObject({ thinking_token_budget: 16384, reasoning_effort: "xhigh" });
    expect("level" in sent[0]!).toBe(false);
    expect(sent[1]).toMatchObject({ thinking_token_budget: 2000, reasoning_effort: "medium", chat_template_kwargs: { enable_thinking: false } });
  });

  test("the listing omits a level an admin ceiling flattens to Standard", () => {
    expect(listedEffortLevels(SPLASH_EFFORT_LEVELS)).toEqual([{ id: "boost", thinking_budget_tokens: 8192, reply_tokens: 8192 }, { id: "max", thinking_budget_tokens: 16384, reply_tokens: 16384 }]);
    expect(listedEffortLevels(SPLASH_EFFORT_LEVELS, 2000)).toEqual([]);
  });
});
