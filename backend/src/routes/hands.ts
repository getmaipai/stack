import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { HandLandmarksError, handLandmarksService } from "@/hands/handLandmarks";

const formSchema = z.object({ image: z.custom<File>((value) => value instanceof File, "Send one JPEG picture.").openapi({ type: "string", format: "binary" }) });
const responseSchema = z.object({ hands: z.array(z.object({ points: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).length(21), score: z.number().min(0).max(1) })).max(2) });
const route = createRoute({ method: "post", path: "/images/hands/landmarks", tags: ["Roles"], summary: "Return normalized hand landmark points from one JPEG", request: { body: { required: true, content: { "multipart/form-data": { schema: formSchema } } } }, responses: { 200: { content: { "application/json": { schema: responseSchema } }, description: "Up to two hands with 21 MediaPipe Hand Landmarker points each; input is discarded." }, 413: { description: "Picture is over 2 MB." }, 415: { description: "Input is not a complete JPEG." }, 429: { description: "Rate or in-flight request limit reached." }, 503: { description: "Optional component is not installed or memory was refused." } } });
export const handRoutes = apiRouter<AppEnv>();
handRoutes.openapi(route, async (c) => { const form = c.req.valid("form"); try { return c.json(await handLandmarksService.landmarks("local", new Uint8Array(await form.image.arrayBuffer()), c.req.raw.signal), 200); } catch (error) { if (error instanceof HandLandmarksError) return c.json({ error: error.message, code: error.code }, error.status as 429); return c.json({ error: "Hand landmarks failed. Try again.", code: "failed" }, 500); } });
