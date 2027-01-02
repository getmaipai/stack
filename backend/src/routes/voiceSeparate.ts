import { createRoute, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { VOICE_SEPARATE_MAX_BASE64_CHARS, VoiceSeparateError, voiceSeparateService, type VoiceSeparateService } from "@/separate/separate";

const RequestSchema = z.object({
  audio_base64: z.string().openapi({ description: "Base64 of a 16-bit PCM WAV, or of raw 16 kHz mono s16le PCM; 1 to 15 seconds." }),
  reference_embedding: z.array(z.any()).optional().openapi({ type: "array", items: { type: "number" }, description: "A speaker vector from /v1/audio/speaker-embedding; each stream is scored against it." }),
  reference_embeddings: z.array(z.array(z.any())).optional().openapi({ type: "array", minItems: 1, maxItems: 8, items: { type: "array", items: { type: "number" } }, description: "1 to 8 such vectors; each score is the highest over them. Not with reference_embedding." }),
});
const StreamSchema = z.object({
  audio_base64: z.string().openapi({ description: "16 kHz mono 16-bit WAV." }),
  score: z.number().nullable().openapi({ description: "Cosine similarity to the reference vector (the highest over several), or null." }),
  share: z.number().openapi({ description: "0 to 1: this stream's part of the input's energy, by a least squares fit of the input as both streams. The two sum to 1." }),
});
const ResultSchema = z.object({ model_id: z.string(), sample_rate: z.literal(16000), streams: z.array(StreamSchema).length(2), ms: z.number() });
const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const failure = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });
const route = createRoute({
  method: "post", path: "/audio/separate", tags: ["Roles"], summary: "Split a short clip into two voices, in memory only",
  request: { body: { required: true, content: { "application/json": { schema: RequestSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResultSchema } }, description: "Two separated streams and the worker's time." },
    400: failure("Not readable audio, or a bad reference_embedding."),
    413: failure("Audio is over 15 seconds, or the body is too large."),
    422: failure("Audio is under 1 second."),
    500: failure("Separation failed."),
    503: failure("Voice separation is not installed, or memory is tight."),
  },
});

/** The audio string plus room for the JSON around it and eight reference vectors. */
const MAX_BODY_BYTES = VOICE_SEPARATE_MAX_BASE64_CHARS + 64_000;

export function createVoiceSeparateRoutes(service: VoiceSeparateService) {
  const routes = apiRouter<AppEnv>();
  routes.use("/audio/separate", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "Audio must be 15 seconds or shorter. Send it as 16 kHz mono and try again.", code: "too_long" }, 413) }));
  routes.openapi(route, async (c) => {
    const body = c.req.valid("json");
    try {
      const result = await service.separate(body.audio_base64 ?? "", { one: body.reference_embedding, many: body.reference_embeddings }, c.req.raw.signal);
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof VoiceSeparateError) return c.json({ error: error.message, code: error.code }, error.status as never);
      return c.json({ error: "The two voices could not be separated. Try again.", code: "failed" }, 500);
    }
  });
  return routes;
}

export const voiceSeparateRoutes = createVoiceSeparateRoutes(voiceSeparateService);
