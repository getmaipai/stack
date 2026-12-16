// CLASSIFY-ROUTE-01: POST /v1/classify asks the chat role for one label of
// a fixed set. Background work, so no heavyGate.begin here.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { EngineUnavailableError } from "@/lib/supervisor";
import { noEngineResponse } from "@/lib/router";
import { RoleReplyHeaders } from "@maipai/spec/stack/ts/role-reply-headers.js";
import { BadLabelError, classifyText } from "@/lib/classify";

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const postClassify = createRoute({
  method: "post", path: "/classify", tags: ["Roles"], summary: "Classify text into one label of a fixed set",
  request: { body: { content: { "application/json": { schema: z.object({ set: z.enum(["mail_worth"]), text: z.string().min(1).max(20_000) }).strict() } } } },
  responses: {
    200: { content: { "application/json": { schema: z.object({ label: z.string() }) } }, description: "The chosen label." },
    400: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown set or empty text." },
    502: { content: { "application/json": { schema: ErrorSchema } }, description: "The engine answered with an unusable label or failed." },
    503: { content: { "application/json": { schema: ErrorSchema } }, description: "No engine is ready for the chat role." },
  },
});

export const classifyRoutes = apiRouter<AppEnv>();
classifyRoutes.openapi(postClassify, async (c) => {
  const { set, text } = c.req.valid("json");
  let headers: Record<string, string> = {};
  try {
    const label = await classifyText(set, text, c.req.raw.signal, (received) => { headers = received; });
    for (const [name, value] of Object.entries(RoleReplyHeaders.parse(headers))) c.header(name, value);
    return c.json({ label }, 200);
  } catch (error) {
    if (error instanceof EngineUnavailableError) {
      const result = noEngineResponse("chat", error.reason);
      for (const [name, value] of Object.entries(result.headers)) c.header(name, value);
      return c.json(result.body as never, result.status as never);
    }
    if (error instanceof BadLabelError) return c.json({ error: error.message, code: "bad_label" }, 502);
    return c.json({ error: "Classification failed before the chat engine could answer. Check that a chat engine is running, then try again.", code: "classify_failed" }, 502);
  }
});
