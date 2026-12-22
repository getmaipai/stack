import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { FindObjectsError, findObjectsService } from "@/find/objects";

const FormSchema = z.object({
  image: z.custom<File>((v) => v instanceof File, "Send one JPEG picture.").openapi({ type: "string", format: "binary" }),
  source: z.string().min(1).max(200),
  queries: z.string().openapi({ description: "JSON array of 1 to 8 object names." }),
  min_score: z.string().optional().openapi({ description: "Optional confidence threshold from 0 to 1 (default 0.15)." }),
});
const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const ResultSchema = z.object({ objects: z.array(z.object({ query: z.string(), score: z.number(), box: z.tuple([z.number(), z.number(), z.number(), z.number()]) })), model: z.string(), cost: z.object({ ms: z.number() }) });
const failure = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });
const route = createRoute({ method: "post", path: "/images/objects/find", tags: ["Roles"], summary: "Find queried objects in one picture, in memory only", request: { body: { required: true, content: { "multipart/form-data": { schema: FormSchema } } } }, responses: { 200: { content: { "application/json": { schema: ResultSchema } }, description: "Matching objects, boxes as picture fractions, and elapsed time." }, 413: failure("The picture is over 4 MB."), 415: failure("Not a complete JPEG."), 422: failure("Queries or min_score are invalid."), 429: failure("More than 60 pictures a minute from one source."), 500: failure("Object finding failed."), 503: failure("The OWLv2 model is unavailable or memory is tight.") } });
export const findObjectsRoutes = apiRouter<AppEnv>();
findObjectsRoutes.openapi(route, async (c) => {
  const form = c.req.valid("form");
  try {
    const queries: unknown = JSON.parse(form.queries);
    const score = form.min_score === undefined ? 0.15 : Number(form.min_score);
    if (!Array.isArray(queries) || queries.length < 1 || queries.length > 8 || queries.some((q) => typeof q !== "string" || q.length < 2 || q.length > 40 || !/^[A-Za-z -]+$/.test(q)) || !Number.isFinite(score) || score < 0 || score > 1) throw new FindObjectsError("bad_queries", "Send 1 to 8 queries, each 2 to 40 letters, spaces or hyphens; min_score must be between 0 and 1.", 422);
    return c.json(await findObjectsService.find(form.source, new Uint8Array(await form.image.arrayBuffer()), queries, score, c.req.raw.signal), 200);
  } catch (error) {
    if (error instanceof FindObjectsError) return c.json({ error: error.message, code: error.code }, error.status as 500);
    if (error instanceof SyntaxError) return c.json({ error: "queries must be a JSON array of strings.", code: "bad_queries" }, 422);
    return c.json({ error: "Object finding failed. Try again.", code: "failed" }, 500);
  }
});
