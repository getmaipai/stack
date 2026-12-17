// PERCEPT-11: POST /v1/images/text/read. One JPEG in, the text lines, their boxes and a language out, in memory only.
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { ReadTextError, readTextService } from "@/readText/readText";

const FormSchema = z.object({
  image: z.custom<File>((value) => value instanceof File, "Send one JPEG picture.").openapi({ type: "string", format: "binary" }),
});
const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const ResultSchema = z.object({
  lines: z.array(z.object({ text: z.string(), box: z.tuple([z.number(), z.number(), z.number(), z.number()]).openapi({ description: "[left, top, right, bottom] fractions of the picture, origin at the top left." }), confidence: z.number() })),
  language: z.enum(["en", "es", "pt-BR", "und"]),
  cost: z.object({ ms: z.number() }),
});
const failure = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });

const runRead = async (c: Context<AppEnv, any, { in: { form: z.infer<typeof FormSchema> }; out: { form: z.infer<typeof FormSchema> } }>) => {
  const form = c.req.valid("form");
  try {
    const result = await readTextService.read(new Uint8Array(await form.image.arrayBuffer()), c.req.raw.signal);
    return c.json(result, 200);
  } catch (error) {
    if (error instanceof ReadTextError) return c.json({ error: error.message, code: error.code }, error.status as 500);
    if (error instanceof SyntaxError) return c.json({ error: "The reader returned an answer that was not JSON. Try again.", code: "failed" }, 500);
    return c.json({ error: `Reading the text failed: ${error instanceof Error ? error.message : String(error)}. Try again.`, code: "failed" }, 500);
  }
};

const readTextRoute = createRoute({
  method: "post",
  path: "/images/text/read",
  tags: ["Roles"],
  summary: "Read the text in one picture with Apple's Vision framework, in memory only",
  request: { body: { required: true, content: { "multipart/form-data": { schema: FormSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResultSchema } }, description: "The recognized lines with their boxes as fractions of the picture and the language they are in. Nothing is stored; ask again for a new reading." },
    413: failure("The picture is over 4 MB."),
    415: failure("Not a complete JPEG."),
    500: failure("Vision could not read this picture, or it took too long."),
    503: failure("This computer cannot run the Vision reader."),
  },
});

export const readTextRoutes = apiRouter<AppEnv>();
readTextRoutes.openapi(readTextRoute, runRead);