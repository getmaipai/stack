// PERCEPT-15: POST /v1/video/split. One video in, changed frames and its sound track out, in memory only. The Stack keeps nothing of the file.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { splitVideo } from "@/lib/videoSplit";

const MAX_BYTES = 100 * 1024 * 1024;

const FormSchema = z.object({
  video: z.custom<File>((value) => value instanceof File, "Send one video file.").openapi({ type: "string", format: "binary" }),
});
const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const ResultSchema = z.object({
  frames: z.array(z.object({ at_ms: z.number(), jpeg_b64: z.string() })),
  audio_wav_b64: z.string().nullable(),
  duration_ms: z.number(),
});

const splitRoute = createRoute({
  method: "post",
  path: "/video/split",
  tags: ["Video"],
  summary: "Split a video into its changed frames and its sound track, with no model",
  request: { body: { required: true, content: { "multipart/form-data": { schema: FormSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResultSchema } }, description: "Up to 16 JPEGs at scene changes, the sound as 16 kHz mono WAV when there is a sound track, and the duration. Nothing is stored." },
    413: { content: { "application/json": { schema: ErrorSchema } }, description: "The video is over 100 MB." },
    415: { content: { "application/json": { schema: ErrorSchema } }, description: "Not a readable video." },
    500: { content: { "application/json": { schema: ErrorSchema } }, description: "Split failed." },
  },
});

export const videoSplitRoutes = apiRouter<AppEnv>();
videoSplitRoutes.openapi(splitRoute, async (c) => {
  const form = c.req.valid("form");
  const bytes = new Uint8Array(await form.video.arrayBuffer());
  if (bytes.byteLength > MAX_BYTES) return c.json({ error: "The video is larger than 100 MB. Send a smaller clip.", code: "too_large" }, 413);
  try {
    const result = await splitVideo(bytes, c.req.raw.signal);
    if (result.frames.length === 0 && result.duration_ms === 0) return c.json({ error: "That file is not a video this computer can read. Send an mp4, mov or webm file.", code: "not_video" }, 415);
    return c.json(result, 200);
  } catch {
    return c.json({ error: "That file is not a video this computer can read. Send an mp4, mov or webm file.", code: "not_video" }, 415);
  }
});
