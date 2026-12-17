// PLACE-01: POST /v1/images/places/fingerprint. One JPEG in, one fingerprint out, in memory only. The Stack keeps no picture.
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { PlaceError, placeService } from "@/place/place";

const FormSchema = z.object({
  image: z.custom<File>((value) => value instanceof File, "Send one JPEG picture.").openapi({ type: "string", format: "binary" }),
  source: z.string().min(1).max(200).openapi({ description: "Which camera this picture is from (a robot's device id). Only a key for the per minute limit." }),
  box: z.string().optional().openapi({ description: "One box as [left, top, right, bottom] fractions of the picture, like [0.1,0.2,0.5,0.6]." }),
  masks: z.string().optional().openapi({ description: "Up to 16 masks, each as [left, top, right, bottom] fractions of the picture." }),
});
const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const ResultSchema = z.object({
  vector_b64: z.string(),
  dims: z.number().int(),
  model: z.string(),
  cost: z.object({ ms: z.number() }),
});
const failure = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });

/** Parses the JSON strings of the form; invalid JSON is a bad_box refusal with an example to copy. */
const parseJson = <T>(text: string | undefined): T[] | undefined => {
  if (text === undefined) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new SyntaxError("not an array");
  return parsed as T[];
};

type PlaceForm = z.infer<typeof FormSchema>;

/** Runs one fingerprint through the same service and maps its errors. Shared by the place and thing routes so both answer with the same shapes and messages. `sourceKey` keys the per minute limit; the thing route prefixes it so a logo has its own budget apart from the camera's place pictures. */
const runFingerprint = async (c: Context<AppEnv, any, { in: { form: PlaceForm }; out: { form: PlaceForm } }>, sourceKey: string) => {
  const form = c.req.valid("form");
  try {
    const box = parseJson<number>(form.box);
    const masks = parseJson<number[]>(form.masks);
    const result = await placeService.fingerprint(sourceKey, new Uint8Array(await form.image.arrayBuffer()), { ...(box ? { box } : {}), ...(masks ? { masks } : {}) }, c.req.raw.signal);
    return c.json(result, 200);
  } catch (error) {
    if (error instanceof PlaceError) return c.json({ error: error.message, code: error.code }, error.status as 500);
    if (error instanceof SyntaxError) return c.json({ error: "box and masks must be JSON arrays, like [0.1,0.2,0.5,0.6]. Fix the request and try again.", code: "bad_box" }, 422);
    return c.json({ error: "Place failed. Try again.", code: "failed" }, 500);
  }
};

const placeRoute = createRoute({
  method: "post",
  path: "/images/places/fingerprint",
  tags: ["Roles"],
  summary: "Fingerprint one picture so a place or a thing can be recognized again, in memory only",
  request: { body: { required: true, content: { "multipart/form-data": { schema: FormSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResultSchema } }, description: "The fingerprint vector, its length and what it cost. Nothing is stored but counts; ask again for a new fingerprint." },
    413: failure("The picture is over 4 MB."),
    415: failure("Not a complete JPEG."),
    422: failure("A box or mask is wrong, or box/masks is not JSON."),
    429: failure("More than 60 pictures a minute from one source."),
    500: failure("Place failed."),
    503: failure("The place fingerprint model is not installed, not enough memory, or this computer cannot run it."),
  },
});

export const placeRoutes = apiRouter<AppEnv>();
placeRoutes.openapi(placeRoute, (c) => runFingerprint(c, c.req.valid("form").source));

const thingFormSchema = FormSchema.omit({ masks: true });

const thingRoute = createRoute({
  method: "post",
  path: "/images/things/fingerprint",
  tags: ["Roles"],
  summary: "Fingerprint one thing or logo so it can be recognized again, in memory only",
  request: { body: { required: true, content: { "multipart/form-data": { schema: thingFormSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResultSchema } }, description: "The fingerprint vector, its length and what it cost. Nothing is stored but counts; ask again for a new fingerprint." },
    413: failure("The picture is over 4 MB."),
    415: failure("Not a complete JPEG."),
    422: failure("A box or mask is wrong, or box/masks is not JSON."),
    429: failure("More than 60 pictures a minute from one source."),
    500: failure("Place failed."),
    503: failure("The place fingerprint model is not installed, not enough memory, or this computer cannot run it."),
  },
});

placeRoutes.openapi(thingRoute, (c) => runFingerprint(c, `thing:${c.req.valid("form").source}`));