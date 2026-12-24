import { admissionCaller } from "@/lib/admissionCaller";
// POST /v1/videos/talking-head (TALKINGHEAD-01): a clip of one portrait speaking one line of speech, as a job (the job API with a wait: 200 when it
// finished inside timeout_ms, otherwise 202 and poll /stack/v1/jobs/{job}), the same shape as POST /v1/images/talk-frames. Cancel with
// DELETE /stack/v1/jobs/{job}. The clip waits ten minutes in memory.
//
// Safety posture: the Stack decides nothing about who is in the picture. Home decides who may call this route, screens the picture and holds the
// photo consent; this route refuses a request that does not carry them, in this order, before any file is read or any engine is started:
// 1. `audience` (adult or minor), 2. `photo_consent`, 3. the picture and the speech, 4. the job. No picture, speech or clip is logged.
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter } from "@maipai/core/src/openapi";
import { RoleReplyHeaders } from "@maipai/spec/stack/ts/role-reply-headers.js";
import type { AppEnv } from "@/types";
import { identityHeaders } from "@/lib/identity";
import { hasJobRunner, submitJob, waitForJob } from "@/lib/jobs";
import { imageDimensions } from "@/media/maskStill";
import { TALKINGHEAD_LIMITS, checkAudio, checkImage, talkingHeadGate } from "@/packs/talkinghead-f16/talkinghead";
import { bindTalkingHeadInput, dropTalkingHeadInput, stashTalkingHeadInput, takeTalkingHeadResult } from "@/talkinghead/talkingHead";
import { TALKING_HEAD_JOB_KIND, type TalkingHeadJobResult } from "@/talkinghead/jobs";

const DEFAULT_WAIT_MS = 120_000;
const MAX_WAIT_MS = 600_000;

const FormSchema = z.object({
  audience: z.string().optional().openapi({ example: "adult", description: "Who the clip is for, set by Home from the person's age band: `adult` or `minor`. Required; checked first." }),
  photo_consent: z.string().optional().openapi({ example: "true", description: "`true` when the person in the picture agreed to be made to talk, as Home recorded it. Required; checked second." }),
  image: z.custom<File>((value) => value === undefined || value instanceof File, "Send the picture as a file.").optional().openapi({ type: "string", format: "binary", description: `A portrait with one clear face (PNG or JPEG), at most ${TALKINGHEAD_LIMITS.max_megapixels} megapixels and ${TALKINGHEAD_LIMITS.max_image_bytes / 1024 / 1024} MB, at least ${TALKINGHEAD_LIMITS.min_image_edge} pixels on a side. The clip has the picture's own size (the animated face is pasted back into it).` }),
  audio: z.custom<File>((value) => value === undefined || value instanceof File, "Send the speech as a file.").optional().openapi({ type: "string", format: "binary", description: `A WAV file: ${TALKINGHEAD_LIMITS.sample_rate / 1000} kHz, mono, 16-bit, ${TALKINGHEAD_LIMITS.min_audio_seconds} to ${TALKINGHEAD_LIMITS.max_audio_seconds} seconds.` }),
  seed: z.string().optional().openapi({ description: "Whole number; the same picture, speech and seed give a similar (not identical) clip." }),
  head_motion: z.string().optional().openapi({ description: `Head movement strength, ${TALKINGHEAD_LIMITS.head_motion.min} (still) to ${TALKINGHEAD_LIMITS.head_motion.max}. Left out, the model's own movement, which is large.` }),
  with_audio: z.string().optional().openapi({ description: "`false` leaves the speech out of the mp4. Default true." }),
  timeout_ms: z.string().optional().openapi({ description: `How long this request waits before answering 202 with the job id. Default ${DEFAULT_WAIT_MS}.` }),
});
const ClipSchema = z.object({
  url: z.string().openapi({ description: "GET this for the mp4 (H.264, yuv420p, faststart). Kept ten minutes." }),
  content_type: z.literal("video/mp4"), width: z.number().int(), height: z.number().int(), fps: z.number(), frames: z.number().int(), seconds: z.number(), bytes: z.number().int(),
  has_audio: z.boolean(), seed: z.number().int().nullable(),
  face_box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).nullable().openapi({ description: "Where the face was found in the clip's pixels. Null: the engine does not report it." }),
  ms: z.number().int(), peak_bytes: z.number().int().nullable().openapi({ description: "The engine's peak memory footprint for this run, when the platform reports it." }),
});
const ResponseSchema = z.object({ created: z.number().int(), job: z.string(), data: z.array(ClipSchema).openapi({ description: "One clip when finished; empty on 202." }) });
const ErrorSchema = z.object({ error: z.string(), code: z.string(), job: z.string().optional() });

const postRoute = createRoute({
  method: "post", path: "/videos/talking-head", tags: ["Roles"], summary: "Make a portrait talk (the job API with a wait)",
  request: { body: { content: { "multipart/form-data": { schema: FormSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResponseSchema } }, description: "The clip is ready; `data[0].url` is where to fetch it." },
    202: { content: { "application/json": { schema: ResponseSchema } }, description: "Still running past timeout_ms (`data` is empty); poll /stack/v1/jobs/{job}; its `result` holds the counts and, when done, fetch GET /v1/videos/talking-head/{job}." },
    413: { content: { "application/json": { schema: ErrorSchema } }, description: "The picture or the audio is too big (image_too_large, audio_too_large)." },
    422: { content: { "application/json": { schema: ErrorSchema } }, description: "A gate or a file refused it, and `error` says what to change: audience_required, audience_invalid, consent_required, bad_image, image_too_small, bad_audio, audio_too_long, audio_too_short, bad_head_motion, or no_face (no face found in the picture)." },
    429: { content: { "application/json": { schema: ErrorSchema } }, description: "The video queue is full; try again when a job has finished." },
    499: { content: { "application/json": { schema: ErrorSchema } }, description: "The job was cancelled." },
    500: { content: { "application/json": { schema: ErrorSchema } }, description: "The engine failed on this picture (engine_failed, encode_failed, failed)." },
    503: { content: { "application/json": { schema: ErrorSchema } }, description: "Not available on this computer (unsupported), not set up and the setup failed (setup_failed), or there is no free memory for it (no_memory); `error` says what to do." },
  },
});
const getRoute = createRoute({
  method: "get", path: "/videos/talking-head/{job}", tags: ["Roles"], summary: "A finished talking clip's facts",
  request: { params: z.object({ job: z.string() }) },
  responses: { 200: { content: { "application/json": { schema: ResponseSchema } }, description: "The clip's facts and its `url`." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Expired after ten minutes or never made." } },
});
const clipRoute = createRoute({
  method: "get", path: "/videos/talking-head/{job}/clip.mp4", tags: ["Roles"], summary: "The finished clip (kept in memory for ten minutes)",
  request: { params: z.object({ job: z.string() }) },
  responses: { 200: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, description: "The mp4." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Expired or never made." } },
});

function reply(c: Context, body: unknown, status: number) {
  for (const [name, value] of Object.entries(RoleReplyHeaders.parse(identityHeaders(null)))) c.header(name, value);
  return c.json(body as never, status as never);
}
const wholeNumber = (text: string | undefined): number | undefined | null => {
  if (text === undefined || text.trim() === "") return undefined;
  return /^\d{1,10}$/.test(text.trim()) ? Number(text.trim()) : null;
};
const clipData = (id: string, kept: NonNullable<ReturnType<typeof takeTalkingHeadResult>>) => ({
  url: `/v1/videos/talking-head/${id}/clip.mp4`, content_type: "video/mp4" as const, width: kept.width, height: kept.height, fps: kept.fps, frames: kept.frames, seconds: kept.seconds, bytes: kept.mp4.byteLength,
  has_audio: kept.hasAudio, seed: kept.seed, face_box: kept.faceBox, ms: kept.ms, peak_bytes: kept.peakBytes,
});

export const talkingHeadRoutes = apiRouter<AppEnv>();
talkingHeadRoutes.openapi(postRoute, async (c) => {
  const form = c.req.valid("form");
  // 1 and 2: the gates, in this order, before a file is read.
  const refused = talkingHeadGate({ audience: form.audience, photo_consent: form.photo_consent });
  if (refused) return reply(c, { error: refused.message, code: refused.code }, refused.status) as never;
  // 3: the files and the numbers.
  if (!form.image || form.image.size === 0) return reply(c, { error: "A picture is required. Send a PNG or JPEG portrait.", code: "bad_image" }, 422) as never;
  if (!form.audio || form.audio.size === 0) return reply(c, { error: "The speech is required. Send a 16 kHz mono WAV file.", code: "bad_audio" }, 422) as never;
  if (form.image.size > TALKINGHEAD_LIMITS.max_image_bytes) return reply(c, { error: `The picture is over ${TALKINGHEAD_LIMITS.max_image_bytes / 1024 / 1024} MB. Send a smaller one.`, code: "image_too_large" }, 413) as never;
  if (form.audio.size > TALKINGHEAD_LIMITS.max_audio_bytes) return reply(c, { error: `The audio file is over ${TALKINGHEAD_LIMITS.max_audio_bytes / 1_000_000} MB. Send at most ${TALKINGHEAD_LIMITS.max_audio_seconds} seconds of 16 kHz mono speech.`, code: "audio_too_large" }, 413) as never;
  const image = new Uint8Array(await form.image.arrayBuffer());
  const audio = new Uint8Array(await form.audio.arrayBuffer());
  const audioRefusal = checkAudio(audio) ?? checkImage(image, imageDimensions(image));
  if (audioRefusal) return reply(c, { error: audioRefusal.message, code: audioRefusal.code }, audioRefusal.status) as never;
  const seed = wholeNumber(form.seed);
  if (seed === null) return reply(c, { error: "The seed is a whole number from 0 up.", code: "bad_seed" }, 422) as never;
  let headMotion: number | undefined;
  if (form.head_motion !== undefined && form.head_motion.trim() !== "") {
    headMotion = Number(form.head_motion);
    if (!Number.isFinite(headMotion) || headMotion < TALKINGHEAD_LIMITS.head_motion.min || headMotion > TALKINGHEAD_LIMITS.head_motion.max) return reply(c, { error: `Head motion is a number from ${TALKINGHEAD_LIMITS.head_motion.min} to ${TALKINGHEAD_LIMITS.head_motion.max}.`, code: "bad_head_motion" }, 422) as never;
  }
  const wait = wholeNumber(form.timeout_ms);
  if (wait === null || (wait !== undefined && (wait < 1 || wait > MAX_WAIT_MS))) return reply(c, { error: `timeout_ms is a whole number from 1 to ${MAX_WAIT_MS}.`, code: "bad_timeout" }, 422) as never;
  if (!hasJobRunner(TALKING_HEAD_JOB_KIND)) return reply(c, { error: "Talking pictures are not available on this machine.", code: "unsupported" }, 503) as never;
  // 4: the job.
  const token = crypto.randomUUID();
  stashTalkingHeadInput(token, { image, audio, seed, headMotion, withAudio: form.with_audio?.trim().toLowerCase() !== "false" });
  const submitted = submitJob({ caller: admissionCaller(c), kind: TALKING_HEAD_JOB_KIND, role: "video", input: { token, audience: form.audience } });
  if ("refused" in submitted) dropTalkingHeadInput(token);
  if ("refused" in submitted) return reply(c, { error: submitted.reason, code: submitted.code ?? "unsupported" }, submitted.code === "queue_full" ? 429 : (submitted.status ?? 503)) as never;
  bindTalkingHeadInput(token, submitted.job.id);
  const created = Math.floor(new Date(submitted.job.createdAt).getTime() / 1000);
  const settled = await waitForJob(submitted.job.id, wait ?? DEFAULT_WAIT_MS);
  if (!settled || settled.state === "queued" || settled.state === "running") return reply(c, { created, job: submitted.job.id, data: [] }, 202) as never;
  if (settled.state === "cancelled") return reply(c, { error: "The talking picture was cancelled.", code: "cancelled", job: settled.id }, 499) as never;
  const outcome = settled.result as TalkingHeadJobResult | null;
  if (outcome?.rejected) return reply(c, { error: outcome.rejected.message, code: outcome.rejected.code, job: settled.id }, outcome.rejected.status) as never;
  if (settled.state !== "done") return reply(c, { error: settled.reason ?? "The talking picture could not be made. Try again.", code: settled.reason && /memory/i.test(settled.reason) ? "no_memory" : "failed", job: settled.id }, /memory/i.test(settled.reason ?? "") ? 503 : 500) as never;
  const kept = takeTalkingHeadResult(settled.id);
  if (!kept) return reply(c, { error: "The result is no longer held; send the picture again.", code: "expired", job: settled.id }, 500) as never;
  return reply(c, { created, job: settled.id, data: [clipData(settled.id, kept)] }, 200) as never;
});
talkingHeadRoutes.openapi(getRoute, (c) => {
  const { job } = c.req.valid("param");
  const kept = takeTalkingHeadResult(job);
  if (!kept) return reply(c, { error: "No such clip: it expired after ten minutes or was never made. Send the picture again.", code: "expired" }, 404) as never;
  return reply(c, { created: 0, job, data: [clipData(job, kept)] }, 200) as never;
});
talkingHeadRoutes.openapi(clipRoute, (c) => {
  const { job } = c.req.valid("param");
  const kept = takeTalkingHeadResult(job);
  if (!kept) return reply(c, { error: "No such clip: it expired after ten minutes or was never made. Send the picture again.", code: "expired" }, 404) as never;
  return new Response(kept.mp4, { status: 200, headers: { "content-type": "video/mp4", "content-length": String(kept.mp4.byteLength), "accept-ranges": "none", "cache-control": "no-store" } }) as never;
});
