// CODE-STACK-01 S3: what the Stack does to a coding request, and nothing
// else. The Stack never translates a wire: the pinned llama-server serves
// Anthropic Messages, OpenAI Responses and chat completions itself and its
// bytes pass through. Three things change on the way in, each pure and each
// pinned by tests/codingWires.test.ts:
//   1. client sampling is dropped and the pin's sampling is set (design 3.6);
//   2. thinking budgets are clamped to stack.engines.coding.thinking_budget_ceiling,
//      and a request that turned thinking off really gets it off (S3b: the
//      engine's /v1/messages ignores `thinking: {type: "disabled"}`, so the
//      Stack forwards chat_template_kwargs.enable_thinking = false);
//   3. a wire the engine does not serve is refused with a plain 501 before
//      the engine is started.

/** The three coding wires beside chat completions, by name. */
export type CodingWire = "messages" | "count_tokens" | "responses";

export const CODING_WIRE_PATHS: Record<CodingWire, string> = {
  messages: "/v1/messages",
  count_tokens: "/v1/messages/count_tokens",
  responses: "/v1/responses",
};

/** The paths a coding request that generates text goes to. Sampling and the
 * thinking budget apply here; the token-count paths carry neither. */
export const CODING_GENERATION_PATHS: readonly string[] = ["/v1/chat/completions", CODING_WIRE_PATHS.messages, CODING_WIRE_PATHS.responses];

/** Which wires each engine serves natively. llama-server b10797 serves all
 * three: its server library carries `/v1/messages`, `/v1/messages/count_tokens`
 * and `/v1/responses` (and `/v1/responses/input_tokens`), checked with
 * `strings` on libllama-server-impl.dylib (docs/dev.md, CODE-STACK-01 S3).
 * An engine not listed serves none of them. The Splash row is S5a's, claimed
 * from a real smoke test and not yet from the engine contract suite. */
export const ENGINE_CODING_WIRES: Record<string, Record<CodingWire, boolean>> = {
  "llama-server": { messages: true, count_tokens: true, responses: true },
  // Splash 1.3.2 (CODE-STACK-01 S5a): all three answered 200 on a real run (a plain "hi" turn on Messages and on Responses, a one-message body on count_tokens). The engine contract suite (ENGINE-SPLASH-01) has not run, so tool turns, streaming shapes and thinking blocks are still unproven. An engine that answers 404 for a path is mapped to a 501 anyway.
  splash: { messages: true, count_tokens: true, responses: true },
};

export function engineServesWire(engine: string | null, wire: CodingWire): boolean {
  return engine !== null && ENGINE_CODING_WIRES[engine]?.[wire] === true;
}

/** The plain sentence for a wire the coding engine does not serve. */
export function wireNotServedMessage(wire: CodingWire, engine: string | null): string {
  const name = wire === "responses" ? "the OpenAI Responses API (/v1/responses)" : wire === "count_tokens" ? "Anthropic token counting (/v1/messages/count_tokens)" : "the Anthropic Messages API (/v1/messages)";
  return `The coding engine${engine ? ` (${engine})` : ""} on this computer does not serve ${name}. Use /v1/chat/completions instead, or ask an admin to update the coding engine.`;
}

/** Sampling fields a client may send that the coding role ignores: the four
 * the model card sets (temperature, top_p, top_k, presence_penalty) and the
 * other knobs that reshape the next-token distribution. `seed`, `stop`,
 * `logit_bias`, `max_tokens` and the output limits are not sampling and pass
 * through. A field the pin does not carry is dropped and the engine's own
 * default applies. */
export const DROPPED_CLIENT_SAMPLING = [
  "temperature", "top_p", "top_k", "min_p", "presence_penalty", "frequency_penalty",
  "repeat_penalty", "repeat_last_n", "typical_p", "mirostat", "mirostat_tau", "mirostat_eta",
] as const;

export function dropClientSampling(body: Record<string, unknown>): Record<string, unknown> {
  const kept = { ...body };
  for (const key of DROPPED_CLIENT_SAMPLING) delete kept[key];
  return kept;
}

/** A request the Stack refuses before the engine sees it; `message` says what to change. */
export class CodingRequestError extends Error {
  readonly status = 400 as const;
  constructor(message: string) { super(message); this.name = "CodingRequestError"; }
}

/** What the Responses wire cannot do here, refused in plain words before the engine starts. The engine's own refusal of `previous_response_id` names its software; the Stack says what to send instead. */
export function refuseUnsupportedResponsesFields(body: Record<string, unknown>): void {
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    throw new CodingRequestError("This coding service does not keep earlier responses. Send the whole conversation with every request.");
  }
}

function clampOne(value: unknown, ceiling: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new CodingRequestError(`${field} must be a number of tokens. Send a whole number, or leave it out to use the household's limit of ${ceiling}.`);
  // -1 asks for unrestricted thinking: the ceiling is the most it gets.
  if (value < 0) return ceiling;
  return Math.min(Math.floor(value), ceiling);
}

/** Splash 1.6.0 answers 400 to a `stop_sequences` that is not an array of strings that each hold a non-whitespace character (1.5.0 took a single string).
 * The Messages wire defines an array, but clients send a single string, so it becomes a one-item array here; whitespace-only items, which Splash refuses, are dropped.
 * Any other shape is left for the engine to refuse by name. Returns a new body; the input is not changed. */
export function normalizeStopSequences(body: Record<string, unknown>): Record<string, unknown> {
  const raw = body.stop_sequences;
  if (typeof raw !== "string" && !Array.isArray(raw)) return body;
  const list = typeof raw === "string" ? [raw] : raw;
  if (!list.every((item) => typeof item === "string")) return body;
  return { ...body, stop_sequences: (list as string[]).filter((item) => item.trim() !== "") };
}

/** Bounds every thinking budget in a coding request by the admin's ceiling.
 *
 * - `thinking_budget_tokens` (the engine's per-request field, also used by
 *   OpenAI-style clients) and Anthropic's `thinking.budget_tokens` become
 *   `min(requested, ceiling)`; -1 (unrestricted) becomes the ceiling.
 * - A request can never raise a budget, and the Stack never adds a budget
 *   or a `thinking` block; an absent budget stays absent (the engine's
 *   launch-level `--reasoning-budget`, set to the ceiling at start, applies).
 *   The Stack never adds `enable_thinking: true`. It adds `enable_thinking:
 *   false` (merged into the caller's `chat_template_kwargs`, the caller's
 *   other keys kept) exactly when the caller turned thinking off:
 *   Anthropic `thinking.type: "disabled"`, `chat_template_kwargs.
 *   enable_thinking: false`, `reasoning_effort: "none"` or Responses
 *   `reasoning.effort: "none"`. The engine's `/v1/messages` converter ignores
 *   `thinking: {type: "disabled"}` (measured on b10797, 2026-10-18) while
 *   `chat_template_kwargs.enable_thinking: false` is honoured, so the explicit
 *   off must reach the template as a kwarg. The Stack has no age signal; Home
 *   sends thinking off for a minor and the Stack makes it real.
 * - A clamped budget that would reach the request's own output limit
 *   (`max_tokens` or `max_completion_tokens`, whichever is smaller) is lowered
 *   to one token under it, because Anthropic requires budget_tokens below
 *   max_tokens. The output limit itself is never raised or lowered.
 * Returns a new body; the input is not changed. */
export function clampThinking(body: Record<string, unknown>, ceiling: number): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  let budget: number | null = null;
  const note = (value: number) => { budget = budget === null ? value : Math.min(budget, value); };
  const bound = Math.max(0, Math.floor(ceiling));
  if (out.thinking_budget_tokens !== undefined) {
    const clamped = clampOne(out.thinking_budget_tokens, bound, "thinking_budget_tokens");
    out.thinking_budget_tokens = clamped;
    note(clamped);
  }
  if (out.thinking !== undefined && out.thinking !== null) {
    if (typeof out.thinking !== "object" || Array.isArray(out.thinking)) throw new CodingRequestError("thinking must be an object like {\"type\": \"enabled\", \"budget_tokens\": 1000}.");
    const thinking = { ...(out.thinking as Record<string, unknown>) };
    if (thinking.budget_tokens !== undefined) {
      const clamped = clampOne(thinking.budget_tokens, bound, "thinking.budget_tokens");
      thinking.budget_tokens = clamped;
      note(clamped);
    }
    out.thinking = thinking;
  }
  if (budget !== null) {
    const limits = [out.max_tokens, out.max_completion_tokens].filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
    const limit = limits.length ? Math.min(...limits) : null;
    if (limit !== null && (budget as number) >= limit) {
      const lowered = Math.max(0, Math.floor(limit) - 1);
      if (typeof out.thinking_budget_tokens === "number") out.thinking_budget_tokens = Math.min(out.thinking_budget_tokens, lowered);
      const thinking = out.thinking as Record<string, unknown> | undefined;
      if (thinking && typeof thinking.budget_tokens === "number") thinking.budget_tokens = Math.min(thinking.budget_tokens, lowered);
    }
  }
  if (callerTurnedThinkingOff(out)) out.chat_template_kwargs = withThinkingOff(out.chat_template_kwargs);
  return out;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** True when the caller asked for thinking to be off, in any of the wires' own words. It is only ever a reason to add `enable_thinking: false`. */
export function callerTurnedThinkingOff(body: Record<string, unknown>): boolean {
  return asObject(body.thinking)?.type === "disabled"
    || asObject(body.chat_template_kwargs)?.enable_thinking === false
    || body.reasoning_effort === "none"
    || asObject(body.reasoning)?.effort === "none";
}

function withThinkingOff(kwargs: unknown): Record<string, unknown> {
  if (kwargs === undefined || kwargs === null) return { enable_thinking: false };
  const given = asObject(kwargs);
  if (!given) throw new CodingRequestError("chat_template_kwargs must be an object like {\"enable_thinking\": false}. Send an object, or leave it out.");
  return { ...given, enable_thinking: false };
}

/** SPLASH-THINK-DEFAULT-01: Splash chat thinks unless told not to, while the llama-server chat engine launches with `--reasoning off`.
 * A request that carries no thinking signal at all (no `enable_thinking`, `thinking`, `reasoning`, `reasoning_effort`, and no
 * `thinking_budget_tokens` other than 0) gets `chat_template_kwargs.enable_thinking: false`, the caller's other kwargs kept.
 * Any signal, including `enable_thinking: true`, is left exactly as sent. Returns a new body. */
export function defaultThinkingOff(body: Record<string, unknown>): Record<string, unknown> {
  const kwargs = asObject(body.chat_template_kwargs);
  const budget = body.thinking_budget_tokens;
  const asked = body.level !== undefined
    || (kwargs !== null && kwargs.enable_thinking !== undefined)
    || (body.thinking !== undefined && body.thinking !== null)
    || (body.reasoning !== undefined && body.reasoning !== null)
    || (body.reasoning_effort !== undefined && body.reasoning_effort !== null)
    || (budget !== undefined && budget !== null && Number(budget) !== 0);
  if (asked) return { ...body };
  return { ...body, chat_template_kwargs: withThinkingOff(body.chat_template_kwargs) };
}
