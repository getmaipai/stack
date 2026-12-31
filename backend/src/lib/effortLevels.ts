// PREP-52: Boost and Max are how hard the one loaded model works on one request: more thinking and more room. No second model.
// The numbers are engine data (engines/splash/engine.json `effort_levels`); this file only applies them to a request body.
export interface EffortLevel { thinking_budget_tokens: number; reasoning_effort: string }
export type EffortLevels = Readonly<Record<string, EffortLevel>>;
export interface EffortOptions { adminCeiling?: number | undefined; contextLength?: number | null | undefined; path?: string | undefined }

/** A budget at or under Standard's is not a level of its own. */
const STANDARD_BUDGET = 2000;
const ANSWER_ROOM = 1024;
const OUTPUT_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;

const asObject = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);

function budgetFor(level: EffortLevel, options: EffortOptions): number {
  const quarter = options.contextLength ? Math.floor(options.contextLength / 4) : Number.POSITIVE_INFINITY;
  return Math.min(level.thinking_budget_tokens, options.adminCeiling ?? Number.POSITIVE_INFINITY, quarter);
}

export function applyEffortLevel(body: Record<string, unknown>, levels: EffortLevels, options: EffortOptions = {}): Record<string, unknown> {
  if (body.level === undefined) return body;
  const { level: asked, ...out } = body;
  const level = typeof asked === "string" && Object.hasOwn(levels, asked) ? levels[asked] : undefined;
  const kwargs = asObject(out.chat_template_kwargs);
  const off = kwargs?.enable_thinking === false || out.reasoning_effort === "none" || asObject(out.thinking)?.type === "disabled";
  if (!level || off) return out;
  const budget = budgetFor(level, options);
  out.thinking_budget_tokens = budget;
  out.reasoning_effort = level.reasoning_effort;
  out.chat_template_kwargs = { ...kwargs, enable_thinking: true };
  if (options.path === "/v1/messages") {
    out.thinking = { type: "enabled", budget_tokens: budget };
    out.output_config = { ...asObject(out.output_config), effort: level.reasoning_effort };
  }
  if (options.path === "/v1/responses") out.reasoning = { ...asObject(out.reasoning), effort: level.reasoning_effort };
  for (const field of OUTPUT_FIELDS) if (typeof out[field] === "number") out[field] = Math.max(out[field] as number, budget + ANSWER_ROOM);
  return out;
}

export function listedEffortLevels(levels: EffortLevels, adminCeiling?: number, contextLength?: number | null): Array<{ id: string; thinking_budget_tokens: number; reply_tokens: number }> {
  return Object.entries(levels).flatMap(([id, level]) => {
    const budget = budgetFor(level, { adminCeiling, contextLength });
    return budget > STANDARD_BUDGET ? [{ id, thinking_budget_tokens: budget, reply_tokens: budget }] : [];
  });
}
