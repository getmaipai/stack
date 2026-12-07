import { admissionCaller } from "@/lib/admissionCaller";
// POST /v1/videos/generations and the job it makes (VIDEO-GEN-02). The same
// job API as images: the clip is submitted, the reply waits up to timeout_ms,
// and past the deadline answers 202 with the job id for Home to come back to.
// Progress is by phase; cancel stops the worker and frees its memory; the
// finished clip (H.264 mp4 and a JPEG poster) is fetched by URL from the
// result store. Home owns who may call this and with what: it applies the age
// band, the surface, the household-name gate and the LoRA rules, then passes
// down the audience and the allowed LoRA list; the Stack applies the hard
// limits and the locks it can check (see video/videoGen.ts).
import { MEMORY_CANCELLED_CODE, PAUSED_LOW_MEMORY, STOPPED_FOR_MEMORY_MAX } from "@/lib/memoryState";
import { adultInput, fullViewAllowed, isAdultJobId } from "@/lib/adultView";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { MessagesError, makeMessagesCopy } from "@/video/messages";
import { AnimatedError, makeAnimated } from "@/video/animated";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { identityHeaders } from "@/lib/identity";
import { RoleReplyHeaders } from "@maipai/spec/stack/ts/role-reply-headers.js";
import { MAX_DRAIN_STATUS, MAX_WAIT_STATUS, cancelJob, getJob, hasJobRunner, isJobPaused, listJobs, submitJob, waitForJob, type Job } from "@/lib/jobs";
import { unnamedJobModel } from "@/lib/choiceRuntime";
import { TierFieldSchema, TierStatusSchema, governorDecides, tierInput, tierOf } from "@/routes/tierField";
import { PAUSED_LABEL } from "@/lib/genProgress";
import { getLora, listLoras, loraPath, LoraError, matchLtxLoraToPack, resolveLoras, type LoraBase } from "@/video/loras";
import { deleteResult, isJobId, ownResultVideo, messagesPath, posterPath, readReceipt, readResult, readTake, receiptPath, videoPath, type VideoResultMeta } from "@/video/results";
import { memoryVerdict, qualityOfModelName, tierAvailability, VIDEO_DEFAULT_SIZE, VIDEO_FPS, VIDEO_MAX_PIXELS, VIDEO_MAX_PROMPT_CHARS, VIDEO_MAX_REFERENCE_BYTES, VIDEO_MAX_SECONDS, VIDEO_MIN_SIDE, VIDEO_QUEUE_MAX, VIDEO_SIZE_STEP, VIDEO_SPECS, videoGen, videoGenRoot, videoModelPaths, type VideoQuality } from "@/video/videoGen";
import { ltx25LoraAdmitBytes, ltx25LoraMode, ltx25LoraProfile, ltx25PackTransformer, LTX25_CLIP_CAP_BYTES, LTX25_LORAS_PER_CLIP, ltx25MaxPeakBytes, ltx25MaxCapBytes, ltx25PeakBytes, snapFrames as ltxSnapFrames } from "@/video/ltx25";
import { checkEdit, EditSourceError, editRuntime, ltx25EditAdmitBytes, ltx25MaxEditSupported, LTX25_EDIT_EXTEND_MAX_SECONDS, LTX25_EDIT_EXTEND_MIN_SECONDS, LTX25_EDIT_RETAKE_MAX_SECONDS, LTX25_EDIT_RETAKE_MIN_SECONDS, LTX25_EDIT_MIN_SOURCE_FRAMES, LTX25_EDIT_MAX_SOURCE_FRAMES, LTX25_MAX_EDIT_MEASURED, planSource, probeSource, type Ltx25EditKind } from "@/video/ltx25Edit";
import { H3_MIN_SECONDS } from "@/video/h3";
import { MediaPathError, resolveReadable } from "@/media/paths";
import { probeFile } from "@/media/probe";
import { defaultToolbox } from "@/media/tools";
import { spawnRunner } from "@/media/run";
import { stashClip, unstashClip, videoFailure, videoPreviewPath, videoProgress, videoTracker, VIDEO_JOB_KIND, type StashedClip } from "@/video/jobs";
import { LTX25_ICLORA_PEAK_BYTES, LTX25_INGREDIENTS_PEAK_BYTES, LTX25_INGREDIENTS_HEIGHT, LTX25_INGREDIENTS_MAX_SECONDS, LTX25_INGREDIENTS_MAX_SHEETS, LTX25_INGREDIENTS_MIN_SECONDS, LTX25_INGREDIENTS_WIDTH, ltx25IngredientsFrames } from "@/video/ltx25";
import { sha256OfFile } from "@/lib/fileHash";
import { INGREDIENTS_ADAPTER_FILE } from "@/packs/videoNames";
import { LTX25_MAX_NAMES } from "@/packs/ltx-2-5-bf16-distilled-mlx-max/names";
import { checkVideoInputs, engineOfQuality, operationOfInputs, resolveVideoSize, rowForRequest, rowsOfEngine, sizeRefusalLine, type VideoRefusal } from "@/video/caps";
import { maxVideoRecipe } from "@/video/recipes";
import { videoRecipe } from "@/video/recipes";

const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 30 * 60_000;

const LoraEntry = z.object({ id: z.string().max(40), strength: z.number().min(0).max(2).optional() });
const VideoRequestSchema = z.object({
  model: z.string().optional().openapi({ description: "Which video model: `video` or `quick` (default, Wan, silent up to 5 s), `ltx25-q8` (LTX-2.5 Standard and Boost), or `ltx25-max` (LTX-2.5 Max). A model id names it too. The retired `detailed` value and the retired LTX-2.3 model id answer 422: use `ltx25-q8` or `ltx25-max`. Unknown names answer 422; an uninstalled model answers 503.", example: "quick" }),
  level: z.enum(["standard", "boost", "max"]).optional(),
  prompt: z.string().trim().min(1).max(VIDEO_MAX_PROMPT_CHARS),
  negative_prompt: z.string().max(VIDEO_MAX_PROMPT_CHARS).optional().openapi({ description: "Accepted. The distilled FastWan model runs without guidance, so it has no effect on the clip." }),
  image: z.string().optional().openapi({ description: "Image to video: the first frame, base64 (a data: URL is fine), PNG, JPEG or WebP, at most 20 MB. image_source is optional. On `ltx25-q8` and `ltx25-max` the picture is the first frame: it is fitted to the clip's true size (scaled to fill, centre-cropped, never stretched) by the Stack." }),
  audio_file: z.string().min(1).max(4096).optional().openapi({ description: "LIPSYNC-G6, `ltx25-max` only: a local WAV, MP3 or M4A path. Requires a start `image`; the clip length is snapped to LTX-2.5's frame rule from the audio duration and the original audio is muxed into the result." }),
  voice_file: z.string().min(1).max(4096).optional().openapi({ description: "LIPSYNC-03: a local WAV, MP3 or M4A path with a clean recording of the clip's spoken lines (at most 10.5 s). After the clip is made the Stack lays it in as the clip's sound track in place of the model's own voice, like a film dub: each stretch of the recording between its pauses is placed where the clip said the same words and paced to last as long (0.8x to 1.35x), so the mouth in the picture already matches and the picture is left untouched. When the clip's words cannot be found (no speech recognizer, or other words) the recording is laid over the clip's speech at one pace (at most 1.25x, then cut) and the mouth is re-animated to follow it (see `mouth`). Any tier; a clip with no sound of its own gets this one." }),
  spoken_lines: z.array(z.string().min(1).max(600)).min(1).max(8).optional().openapi({ description: "LIPSYNC-03: the lines the clip speaks, as text. With no `voice_file`, the Stack speaks them itself after the clip is made, with its own voice engine (VoxCPM2) in one of two pinned starter voices picked from the pitch of the clip's own voice, and lays that clean voice in exactly as `voice_file` describes. Best effort: with another voice engine in effect, or no sound in the clip, the clip keeps its own voice." }),
  mouth: z.enum(["auto", "always", "never"]).optional().openapi({ description: "When the mouth in the picture is re-animated to follow the voice (the lip-sync pass, Apple silicon only). `auto` (default): only after a clean voice was laid in that could not be paced to the clip's own words. `always`: every time; with no clean voice the clip's own voice drives it. `never`: the picture is never touched." }),
  end_image: z.string().optional().openapi({ description: "Image to video, last frame: a second picture the clip ends on, same encoding, types and 20 MB limit as `image`. Needs `image` (422 bad_image without it). Only `ltx25-q8` and `ltx25-max` take one; Quick answers 422 reference_unsupported." }),
  size: z.string().regex(/^\d{3,4}x\d{3,4}$/).optional().openapi({ description: `<width>x<height>. Quick: multiples of ${VIDEO_SIZE_STEP}, area at most ${VIDEO_MAX_PIXELS} pixels (832x480; 480x832 also fits), default ${VIDEO_DEFAULT_SIZE}. ltx25-q8: only 512x256 (up to 10 s), 640x320 and 768x448 (up to 5 s); the nominal 512x288 and 640x352 are accepted and made at the true size, which the reply reports; anything else is refused (bad_size). ltx25-max: only 1024x576 (up to 10 s). Each side at least ${VIDEO_MIN_SIDE}.`, example: VIDEO_DEFAULT_SIZE }),
  source_video: z.string().min(1).max(4096).optional().openapi({ description: "LTX25-EDIT-01, `ltx25-max` only: an absolute path to the clip to edit, a file inside a media folder Home declared (or the Stack's media job folder), the same rule `media.edit` uses for its inputs, so a clip of 100s of MB is never sent as base64. Needs exactly one of `extend_seconds` and `retake_from_seconds`. The Stack reads it, never changes it, and keeps no copy past the job. The source must have a picture and a sound track, be 25 to 241 frames (about 1 to 10 seconds), and be at least 768x448: a source that is not on the measured size table or not at 24 a second is re-made by the Stack's ffmpeg first (scaled to fill and centre-cropped, never stretched), and the result carries the true size. Refusals are 422 `bad_source`, `bad_source_audio`, `source_not_found` and the media path codes." }),
  extend_seconds: z.number().min(LTX25_EDIT_EXTEND_MIN_SECONDS).max(LTX25_EDIT_EXTEND_MAX_SECONDS).optional().openapi({ description: `LTX25-EDIT-01: add this many seconds after the source (${LTX25_EDIT_EXTEND_MIN_SECONDS} to ${LTX25_EDIT_EXTEND_MAX_SECONDS}), continuing its picture and speech from \`prompt\`. Mapped to ceil(seconds x 24 / 8) latent frames of 8 pixel frames each, so a whole number of seconds adds exactly that many (1 s is 3 latent frames, 6 s is 18). The source is kept as it is (re-decoded, about 39.5 dB PSNR against the source) and the new part follows it with no visible seam. Needs \`source_video\` and \`model\` \`ltx25-max\`; excludes \`retake_from_seconds\`.` }),
  retake_from_seconds: z.number().min(LTX25_EDIT_RETAKE_MIN_SECONDS).max(LTX25_EDIT_RETAKE_MAX_SECONDS).optional().openapi({ description: `LTX25-EDIT-01: regenerate the source from this second to its end (${LTX25_EDIT_RETAKE_MIN_SECONDS} to ${LTX25_EDIT_RETAKE_MAX_SECONDS}), picture and speech, from \`prompt\`; the part before it is kept (about 39.7 dB PSNR). The first latent frame at floor(seconds x 24 / 8) is where the new part starts; the end is always the clip end. A start at or past the clip end is 422 \`bad_retake\`. Needs \`source_video\` and \`model\` \`ltx25-max\`; excludes \`extend_seconds\`.` }),
  tail_only: z.number().int().min(LTX25_EDIT_MIN_SOURCE_FRAMES).max(LTX25_EDIT_MAX_SOURCE_FRAMES).optional().openapi({ description: "LTX25-EDIT-02, `ltx25-max` extend or retake only: condition on only the last this many source frames. The count must be 25 to 241; omitted means use the whole source clip." }),
  preview: z.boolean().optional().openapi({ description: "Default true. While the clip runs, the status carries `preview_url`: the first frame of the clip (JPEG, up to 480 px on the long side), drawn from the finished motion the moment the long frame-building stage starts. Pass false to skip it (it costs about a second)." }),
  lipsync: z.boolean().optional().openapi({ description: "The clip speaks lines. Kept for callers that send no lines: by itself it only lets the mouth pass run (see `mouth`, which is `auto` unless sent, so a clip with no clean voice is left as made). Send `spoken_lines` or `voice_file` for the clean voice. Default false." }),
  keep_context: z.boolean().optional().openapi({ description: "Home's continuous-take hint for this shot. Default false." }),
  anchor_to_shot_1: z.boolean().optional().openapi({ description: "LTX request option to anchor later shots to shot 1 when the worker has that reference." }),
  anchor_image_path: z.string().min(1).max(4096).optional().openapi({ description: "Local path to the first shot picture used with anchor_to_shot_1." }),
  keep_latents: z.boolean().optional().openapi({ description: "Retain this clip's latent data when the selected worker exposes it." }),
  seconds: z.number().int().min(1).max(VIDEO_SPECS.ltx25max.maxSeconds).optional().openapi({ description: `Whole seconds (24 frames a second plus the first frame). Quick: 1 to ${VIDEO_MAX_SECONDS}, default ${VIDEO_MAX_SECONDS}. LTX-2.5 limits depend on the selected profile. A number past its ceiling is refused (bad_seconds).` }),
  seed: z.number().int().min(0).max(4_294_967_295).optional(),
  loras: z.array(LoraEntry).max(4).optional().openapi({ description: "LoRAs from the household library (GET /stack/v1/video/loras) to apply, by id, with a strength of 0 to 2 (the record's default when left out). Home decides which ids this caller may name. LTX-2.5 (VIDEO-LORA-05): `ltx25-max` only so far (read `qualities.ltx25max.loras`), at most 2, files whose `base_model` is `ltx-2.5`." }),
  audience: z.enum(["all-ages", "adult"]).optional().openapi({ description: "Who the clip is for, set by Home from the person's age band and the surface. Default all-ages. An adult-only LoRA in the list with audience all-ages is refused (422 lora_not_allowed)." }),
  timeout_ms: z.number().int().positive().max(MAX_WAIT_MS).optional().openapi({ description: `How long this request waits for the clip before answering 202 with the job id. Default ${DEFAULT_WAIT_MS}. A clip takes about two to three minutes.` }),
  tier: TierFieldSchema,
  roles: z.array(z.object({ role: z.enum(["identity", "wardrobe", "voice_reference", "edit_source"]), sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().min(0) })).max(8).optional().openapi({ description: "VF-ROLES-01, set by the generic door only: the typed inputs of a clip request, each as a role and the hash of the file. They are written to the job's receipt and not acted on yet (the capability and route rows do that)." }),
  prompt_writer: z.object({ id: z.string().min(1), version: z.string().min(1) }).optional().openapi({ description: "VF-PROMPT-01, set by the generic door when a pack's prompt writer made `prompt`: its id and version, written to the receipt." }),
  prompt_hints: z.array(z.string().min(1)).max(16).optional().openapi({ description: "VF-PROMPT-01: the writer's hints (counts and advice, never text), written to the receipt." }),
  route: z.object({ name: z.string().min(1), reason: z.string().min(1) }).strict().optional(),
  take_of: z.string().min(1).optional(),
  take_facts: z.object({ part: z.string(), pack_version: z.string(), shape: z.string(), operation: z.string() }).optional(),
  take_level: z.enum(["standard", "boost", "max"]).optional(),
  take_recipe_steps: z.number().int().positive().optional(),
  receiptRecipe: z.object({ id: z.string().min(1), version: z.string().min(1) }).strict().optional(),
  quiet_seconds: z.number().int().min(20).max(3600).optional(),
  quiet_max_wait_seconds: z.number().int().min(0).max(86400).nullable().optional(),
});
const VideoDataSchema = z.object({
  url: z.string().openapi({ description: "GET this for the mp4 (H.264, yuv420p, 24 fps; LTX-2.5 clips can include a sound track, and Quick clips are silent). Supports Range requests." }),
  poster_url: z.string().openapi({ description: "GET this for the JPEG of frame 0." }),
  content_type: z.literal("video/mp4"),
  width: z.number().int(), height: z.number().int(), frames: z.number().int(), fps: z.number().int(), seconds: z.number().int(), seed: z.number().int(),
  model: z.string(), quality: z.enum(["quick", "ltx25", LTX25_MAX_NAMES.quality, "h3", "h3stream"]), audio: z.boolean().openapi({ description: "Whether the model made a sound track. Wan Quick is silent." }), mode: z.enum(["text-to-video", "image-to-video", "extend", "retake", "ic_lora", "swap"]), lora_ids: z.array(z.string()), ms: z.number().int(), bytes: z.number().int(), poster_bytes: z.number().int(),
  receipt_url: z.string().optional().openapi({ description: "VF-RECEIPT-01: GET this for the job's receipt (JSON), on the owner's route only. Absent on a result made before receipts." }),
  native: z.object({ width: z.number().int(), height: z.number().int(), frames: z.number().int(), bytes: z.number().int(), kept: z.boolean() }).optional().openapi({ description: "The file the model made, with its true size; `kept` says it is stored as it was beside the delivered file." }),
  delivered_is: z.enum(["native", "finished", "messaging_copy"]).optional().openapi({ description: "Whether the delivered video.mp4 is the model's own file, a finished (sharpened or enlarged) copy, or the messaging-ready copy." }),
});
const VideoResponseSchema = z.object({ created: z.number().int(), job: z.string(), data: z.array(VideoDataSchema), lora_warnings: z.array(z.object({ id: z.string(), code: z.enum(["untested_on_25", "tested_on_25"]), message: z.string() })).optional().openapi({ description: "LTXD-18B. Present when an LTX-2.3 style ran on an LTX-2.5 clip: one entry per such style. `untested_on_25` = no bench result; `tested_on_25` = a bench clip showed it changes the output." }) });
const ErrorBody = z.object({ error: z.string(), code: z.string(), kind: z.literal("disk").optional(), job: z.string().optional() });
const JobStatusSchema = z.object({
  job: z.string(),
  state: z.enum(["queued", "running", "done", "failed", "cancelled"]),
  phase: z.string().openapi({ description: "queued, waiting for memory, waiting for running jobs (a Max job waits for the running ones to end), waiting for the computer (a Max job waits for the computer to be free enough), starting, setting up (first clip only), loading, rendering, decoding, encoding, ready; failed or cancelled when it ended so." }),
  progress: z.number().int().openapi({ description: "0 to 100 over the whole clip, weighted by where the time goes (decoding is most of it)." }),
  phase_progress: z.number().int().nullable().openapi({ description: "0 to 100 inside the current phase, when the phase has one." }),
  progress_fraction: z.number().nullable().openapi({ description: "0 to 1 over the whole clip, weighted by measured stage times; it moves inside a stage even when the engine reports no count." }),
  stage: z.string().nullable().openapi({ description: "load_text, plan, load_model, motion, frames or save while running; null otherwise." }),
  stage_label: z.string().nullable().openapi({ description: "The stage in words a person reads (\"Putting the frames together, part 5 of 12\")." }),
  step: z.number().int().nullable().openapi({ description: "Motion steps finished, while the stage is `motion`." }),
  steps: z.number().int().nullable().openapi({ description: "Motion steps in all, while the stage is `motion`." }),
  eta_seconds: z.number().int().nullable().openapi({ description: "Whole seconds left, from the medians of earlier clips of the same size and length (a built-in 130 s total until there are some); null until a stage is known." }),
  preview_url: z.string().nullable().openapi({ description: "GET this for the first-frame preview JPEG while running; null until the motion is done, when the request asked for none, or after the job ended (the finished clip has `poster_url`)." }),
  position: z.number().int().nullable().openapi({ description: "Place in line while queued (1 is next)." }),
  tier: TierStatusSchema,
  error: z.string().nullable(), code: z.string().nullable(),
  data: z.array(VideoDataSchema),
});

const postRoute = createRoute({ method: "post", path: "/generations", tags: ["Video"], summary: "Make a clip (the job API with a wait)", request: { body: { content: { "application/json": { schema: VideoRequestSchema } } } }, responses: {
  200: { content: { "application/json": { schema: VideoResponseSchema } }, description: "The clip is ready; `data[0].url` is where to fetch it." },
  202: { content: { "application/json": { schema: VideoResponseSchema } }, description: "Still going past timeout_ms (`data` is empty); poll GET /v1/videos/generations/{job}." },
  413: { content: { "application/json": { schema: ErrorBody } }, description: "The reference picture is larger than 20 MB." },
  422: { content: { "application/json": { schema: ErrorBody } }, description: "The request cannot be done: bad_size, bad_image, unknown_lora, wrong_base_model, lora_not_allowed, too_many_loras, bad_strength, lora_unsupported (LTX-2.5 Standard and Boost, and extend or retake), lora_keys_unsupported (a file the LTX runtime cannot map, such as a kohya file), lora_too_large; `error` says what to change." },
  429: { content: { "application/json": { schema: ErrorBody } }, description: "Four clips are already waiting; try again when one finishes." },
  499: { content: { "application/json": { schema: ErrorBody } }, description: "The job was cancelled." },
  500: { content: { "application/json": { schema: ErrorBody } }, description: "The clip failed (failed, worker_stopped)." },
  503: { content: { "application/json": { schema: ErrorBody } }, description: "Video is off on this computer (not_available_on_this_computer, unsupported), not installed (not_installed), there is no free memory for it (no_memory), or the memory watchdog stopped the clip while it waited (memory_cancelled)." },
  504: { content: { "application/json": { schema: ErrorBody } }, description: "The clip took longer than 15 minutes and was stopped." },
} });
const RestyleRequest = z.object({ model: z.string().optional(), source: z.string().min(1).max(4096), lora: z.string().min(1).max(40), strength: z.number().default(1), prompt: z.string(), seed: z.number().int().min(0).max(4_294_967_295).optional(), conditioning: z.enum(["source", "edges"]).default("source"), timeout_ms: z.number().int().positive().max(MAX_WAIT_MS).optional(), tier: TierFieldSchema, quiet_seconds: z.number().int().min(20).max(3600).optional(), quiet_max_wait_seconds: z.number().int().min(0).max(86400).nullable().optional(), route: z.object({ name: z.string().min(1), reason: z.string().min(1) }).strict().optional() });
const restyleRoute = createRoute({ method: "post", path: "/restyle", tags: ["Video"], summary: "Restyle a video with an installed IC-LoRA", request: { body: { content: { "application/json": { schema: RestyleRequest } } } }, responses: { 200: { content: { "application/json": { schema: VideoResponseSchema } }, description: "The finished restyled clip." }, 202: { content: { "application/json": { schema: VideoResponseSchema } }, description: "The job is still running." }, 422: { content: { "application/json": { schema: ErrorBody } }, description: "The source, profile, LoRA, strength or prompt is not allowed." }, 503: { content: { "application/json": { schema: ErrorBody } }, description: "The model is not installed or memory is unavailable." } } });
/** INGREDIENTS-01: the installed adapter is found by its published file name (kept with the packs, rule E8), in the library record's name or source address. */
export { INGREDIENTS_ADAPTER_FILE };
const INGREDIENTS_MAX_PROMPT_CHARS = 2000;
const IngredientsForm = z.object({
  sheet: z.any().openapi({ type: "array", items: { type: "string", format: "binary" }, description: "One or two reference sheet PNGs, 768x448 each. Repeat the field for the second." }),
  prompt: z.string().openapi({ description: "The full 'Reference sheet: ... Generated video: ...' text, up to 2000 characters." }),
  seconds: z.string().optional().openapi({ description: "Integer 4 to 8, default 8 (frames = 1 + 24 * seconds, at most 193)." }),
  seed: z.string().optional(), audience: z.enum(["all-ages", "adult"]).optional(), timeout_ms: z.string().optional(), route_name: z.string().min(1).optional(), route_reason: z.string().min(1).optional(),
});
const ingredientsRoute = createRoute({ method: "post", path: "/ingredients", tags: ["Video"], summary: "Make a video from one or two reference sheets with the installed Ingredients IC-LoRA (Max only)", request: { body: { content: { "multipart/form-data": { schema: IngredientsForm } } } }, responses: { 200: { content: { "application/json": { schema: VideoResponseSchema } }, description: "The finished clip (mode ic_lora, 768x448, with the sound the model made)." }, 202: { content: { "application/json": { schema: VideoResponseSchema } }, description: "The job is still running." }, 400: { content: { "application/json": { schema: ErrorBody } }, description: "The sheets, prompt, seconds, seed or timeout are not allowed (bad_sheets, bad_prompt, bad_seconds, bad_request)." }, 409: { content: { "application/json": { schema: ErrorBody } }, description: "The Ingredients adapter is not installed (ic_lora_missing) or its file changed (ic_lora_changed)." }, 413: { content: { "application/json": { schema: ErrorBody } }, description: "A sheet is larger than the picture limit." }, 429: { content: { "application/json": { schema: ErrorBody } }, description: "The video queue is full." }, 503: { content: { "application/json": { schema: ErrorBody } }, description: "The Max model is not installed (not_installed), there is no free memory (no_memory) or video is not available here." } } });
const getRoute = createRoute({ method: "get", path: "/generations/{job}", tags: ["Video"], summary: "A clip's state, progress and files", request: { params: z.object({ job: z.string() }) }, responses: {
  200: { content: { "application/json": { schema: JobStatusSchema } }, description: "Poll this every second or two while state is queued or running." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "No such job (it expired or never existed)." },
} });
const videoFileRoute = createRoute({ method: "get", path: "/generations/{job}/video.mp4", tags: ["Video"], summary: "The finished clip (Range requests supported)", request: { params: z.object({ job: z.string() }) }, responses: {
  200: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, description: "The mp4." },
  206: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, description: "A byte range of the mp4." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "The clip is gone: results are kept for a day, or Home deleted it." },
} });
const previewFileRoute = createRoute({ method: "get", path: "/generations/{job}/preview.jpg", tags: ["Video"], summary: "The first-frame preview while a clip is being made", request: { params: z.object({ job: z.string() }) }, responses: {
  200: { content: { "image/jpeg": { schema: z.string().openapi({ format: "binary" }) } }, description: "The preview." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "No preview: the motion is not done yet, none was asked for, or the clip finished." },
} });
const posterFileRoute = createRoute({ method: "get", path: "/generations/{job}/poster.jpg", tags: ["Video"], summary: "The poster frame", request: { params: z.object({ job: z.string() }) }, responses: {
  200: { content: { "image/jpeg": { schema: z.string().openapi({ format: "binary" }) } }, description: "The JPEG of frame 0." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "The poster is gone." },
} });
const receiptFileRoute = createRoute({ method: "get", path: "/generations/{job}/receipt.json", tags: ["Video"], summary: "The job's receipt (VF-RECEIPT-01)", request: { params: z.object({ job: z.string() }) }, responses: {
  200: { content: { "application/json": { schema: z.record(z.string(), z.unknown()) } }, description: "What made the clip: runtime and model, steps, adapter, inputs by role and hash, requested and delivered sizes probed from the files, the finish that ran, the prompt as a byte count and hash. Part of the owner's record: it is not logged and no status route carries it." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "No receipt: the clip is gone, or it was made before receipts." },
} });
const MessagesTitle = z.object({ title: z.string().max(120).optional().openapi({ description: "The title written into the file (the clip's name in a share sheet). Default: MaiPai video." }) });
const messagesFileRoute = createRoute({ method: "get", path: "/generations/{job}/messages.mp4", tags: ["Video"], summary: "The clip prepared for messaging apps (made on first request, then kept)", request: { params: z.object({ job: z.string() }), query: MessagesTitle }, responses: {
  200: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, description: "H.264 yuv420p mp4 with a silent AAC track, the moov box first, a title, at most 20 MB. New clips are already in this form; this makes it for a clip made before." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "The clip is gone." },
  422: { content: { "application/json": { schema: ErrorBody } }, description: "The clip cannot be prepared (too_large)." },
  503: { content: { "application/json": { schema: ErrorBody } }, description: "The video tools are not installed (no_ffmpeg)." },
} });
const messagesConvertRoute = createRoute({ method: "post", path: "/messages", tags: ["Video"], summary: "Prepare any mp4 for messaging apps (stateless; nothing is kept)", request: { headers: z.object({ "x-title": z.string().max(400).optional().openapi({ description: "The title written into the file, percent-encoded (default: MaiPai video). A header, never the URL: it comes from a prompt." }) }), body: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, required: true } }, responses: {
  200: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, description: "The same picture as an H.264 yuv420p mp4 with a silent AAC track (kept when it has one), the moov box first, a title, at most 20 MB. For a clip Home stored before the Stack made them this way." },
  413: { content: { "application/json": { schema: ErrorBody } }, description: "The upload is larger than 100 MB." },
  422: { content: { "application/json": { schema: ErrorBody } }, description: "Not a video (bad_clip) or still over 20 MB (too_large)." },
  503: { content: { "application/json": { schema: ErrorBody } }, description: "The video tools are not installed (no_ffmpeg)." },
} });
const animatedConvertRoute = createRoute({ method: "post", path: "/animated", tags: ["Video"], summary: "Make a looped GIF or animated WebP from an mp4", request: { query: z.object({ format: z.enum(["gif", "webp"]), width: z.coerce.number().int().min(160).max(720).optional(), fps: z.coerce.number().int().min(5).max(20).optional(), seconds: z.coerce.number().int().min(1).max(10).optional() }), body: { content: { "video/mp4": { schema: z.string().openapi({ format: "binary" }) } }, required: true } }, responses: {
  200: { content: { "image/gif": { schema: z.string().openapi({ format: "binary" }) }, "image/webp": { schema: z.string().openapi({ format: "binary" }) } }, description: "A looped animation, at most 25 MB. The upload and output are deleted after the response." },
  400: { content: { "application/json": { schema: ErrorBody } }, description: "The format or options are invalid, or the body is missing." },
  413: { content: { "application/json": { schema: ErrorBody } }, description: "The upload exceeds 100 MB or the output exceeds 25 MB." },
  422: { content: { "application/json": { schema: ErrorBody } }, description: "The file is not readable or WebP encoding is unavailable." },
  503: { content: { "application/json": { schema: ErrorBody } }, description: "Video tools are not installed." },
} });
const deleteRoute = createRoute({ method: "delete", path: "/generations/{job}", tags: ["Video"], summary: "Cancel a clip, or delete a finished one's files", request: { params: z.object({ job: z.string() }) }, responses: {
  200: { content: { "application/json": { schema: z.object({ job: z.string(), state: z.enum(["cancelled", "deleted", "failed"]) }) } }, description: "A queued or running clip is cancelled (the worker stops and its memory returns); a finished clip's files are deleted (Home calls this once it has stored the file)." },
  404: { content: { "application/json": { schema: ErrorBody } }, description: "No such job." },
} });

function reply<T extends Context>(c: T, body: unknown, status: number) {
  for (const [name, value] of Object.entries(RoleReplyHeaders.parse(identityHeaders(null)))) c.header(name, value);
  return c.json(body as never, status as never);
}
const fail = <T extends Context>(c: T, status: number, code: string, error: string, job?: string, kind?: "disk") => reply(c, { error, code, ...(kind ? { kind } : {}), ...(job ? { job } : {}) }, status);

/** A row refusal as the route's plain 422 (a missing installation is a 503, as the model check below it answers). `unsupported` is the code an input the model cannot take has always had. */
function refusal<T extends Context>(c: T, refused: VideoRefusal, unsupported: string) {
  return fail(c, refused.code === "not_installed" ? 503 : 422, refused.code === "input_not_supported" ? unsupported : refused.code, refused.line);
}

function entry(meta: VideoResultMeta) {
  return { url: `/v1/videos/generations/${meta.job}/video.mp4`, poster_url: `/v1/videos/generations/${meta.job}/poster.jpg`, content_type: "video/mp4" as const, width: meta.width, height: meta.height, frames: meta.frames, fps: meta.fps, seconds: meta.seconds, seed: meta.seed, model: meta.model, quality: meta.quality ?? "quick", audio: meta.audio === true, mode: meta.mode, lora_ids: meta.lora_ids, ms: meta.ms, bytes: meta.bytes, poster_bytes: meta.poster_bytes, ...(existsSync(receiptPath(meta.job)) ? { receipt_url: `/v1/videos/generations/${meta.job}/receipt.json` } : {}), ...(meta.native ? { native: meta.native } : {}), ...(meta.delivered_is ? { delivered_is: meta.delivered_is } : {}) };
}

/** "832x480" to width and height, or the sentence to return. The LTX-2.5 and H3 sizes come from the operation rows (video/caps.ts); Quick keeps its own rule. */
export function parseVideoSize(size: string | undefined, quality: VideoQuality = "quick"): { width: number; height: number } | string {
  const spec = VIDEO_SPECS[quality];
  const engine = engineOfQuality(quality);
  if (engine) {
    if (engine === LTX25_MAX_NAMES.quality && size === LTX25_MAX_NAMES.hdLandscape) return { width: 1920, height: 1088 };
    if (engine === LTX25_MAX_NAMES.quality && size === LTX25_MAX_NAMES.hdPortrait) return { width: 1088, height: 1920 };
    return resolveVideoSize(engine, size);
  }
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(size ?? spec.defaultSize);
  if (!match) return `The size must look like ${spec.defaultSize}.`;
  const width = Number(match[1]); const height = Number(match[2]);
  if (width % spec.sizeStep || height % spec.sizeStep) return `Width and height must be multiples of ${spec.sizeStep} (${spec.defaultSize} is the default).`;
  if (width < spec.minSide || height < spec.minSide) return `Each side must be at least ${spec.minSide} pixels.`;
  if (width * height > spec.maxPixels) { const [w, h] = spec.defaultSize.split("x"); return `That size is larger than this computer makes. The most is ${spec.defaultSize} (or ${h}x${w}): ${spec.maxPixels} pixels.`; }
  return { width, height };
}

/** Bytes of a base64 or data: URL picture, or null when it is not valid base64. */
function decodeImage(value: string): Uint8Array | null {
  const raw = value.startsWith("data:") ? value.slice(value.indexOf(",") + 1) : value;
  if (raw.length === 0 || raw.length % 4 === 1 || /[^A-Za-z0-9+/=\s]/.test(raw)) return null;
  try { const bytes = Buffer.from(raw, "base64"); return bytes.length > 0 ? new Uint8Array(bytes) : null; } catch { return null; }
}
function looksLikePicture(bytes: Uint8Array): boolean {
  const png = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const webp = bytes.length > 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  return png || jpeg || webp;
}

function activeClips(): number { return listJobs().filter((job) => job.kind === VIDEO_JOB_KIND && (job.state === "queued" || job.state === "running" || job.state === "stalled")).length; }

/** The stage, ETA and preview of a running clip; all null otherwise. */
function liveFields(id: string, running: boolean) {
  const tracker = running ? videoTracker(id) : null;
  const snap = tracker?.snapshot();
  const preview = tracker?.preview && videoPreviewPath(id) ? tracker.preview : null;
  return {
    progress_fraction: snap && tracker!.started ? Math.round(snap.fraction * 1000) / 1000 : null,
    stage: snap?.stage ?? null, stage_label: running && isJobPaused(id) ? PAUSED_LABEL : snap?.stage_label ?? null, step: snap?.step ?? null, steps: snap?.steps ?? null, eta_seconds: running && isJobPaused(id) ? null : snap?.eta_seconds ?? null,
    preview_url: preview ? `/v1/videos/generations/${id}/preview.jpg?v=${preview.version}` : null,
  };
}

/** ADULT-LOCK-04: an adult job's status without the content: state, phase, progress, estimate and place in line stay; the stage words, step counts, preview, failure text and result go. */
function redactStatus<T extends { state: string; error: string | null; data: unknown[]; preview_url: string | null; stage_label: string | null; step: number | null; steps: number | null }>(status: T): T {
  return { ...status, preview_url: null, stage_label: null, step: null, steps: null, data: [], error: status.error === null ? null : status.state === "failed" ? "This job failed." : status.error };
}
function statusOf(job: Job) {
  const detail = videoProgress(job.id);
  const failure = videoFailure(job.id);
  const state = job.state === "stalled" ? "running" : job.state;
  const phase = state === "queued" ? "queued" : state === "done" ? "ready" : state === "cancelled" && job.status === PAUSED_LOW_MEMORY ? PAUSED_LOW_MEMORY : state === "failed" || state === "cancelled" ? state : detail?.phase ?? (job.status.startsWith("waiting for memory") ? "waiting for memory" : job.status === MAX_DRAIN_STATUS ? "waiting for running jobs" : job.status === MAX_WAIT_STATUS ? "waiting for the computer" : job.status);
  const result = job.state === "done" ? readResult(job.id) : null;
  return {
    job: job.id, tier: tierOf(job), state, phase, progress: Math.round(job.percent), phase_progress: state === "running" && detail ? Math.round(detail.phasePercent) : null, position: job.state === "queued" ? job.position : null,
    ...liveFields(job.id, state === "running"),
    error: job.state === "failed" ? (job.status === STOPPED_FOR_MEMORY_MAX ? job.reason : failure?.message ?? job.reason) ?? "The clip failed." : job.state === "cancelled" ? (job.status === PAUSED_LOW_MEMORY ? job.reason ?? "Paused: this computer is low on memory." : "The clip was cancelled.") : null,
    code: job.state === "failed" ? (job.status === "never_fits" ? "never_fits" : job.status === "no_memory" ? "no_memory" : job.status === STOPPED_FOR_MEMORY_MAX ? MEMORY_CANCELLED_CODE : failure?.code ?? "failed") : job.state === "cancelled" ? (job.status === PAUSED_LOW_MEMORY ? MEMORY_CANCELLED_CODE : "cancelled") : null,
    data: result ? [entry(result)] : [],
  };
}

/** The clip was made for an adult audience (the job record, or the result it left on disk). */
function isAdultClip(id: string, input?: unknown): boolean { return isAdultJobId(id) || (input as { audience?: unknown } | null)?.audience === "adult" || readResult(id)?.audience === "adult"; }
/** A file of an adult clip is answered as if it were not there unless the caller has the full view. */
const hiddenFromCaller = (c: Context, id: string): boolean => isAdultClip(id) && !fullViewAllowed((n) => c.req.header(n));

export const videoV1Routes = apiRouter<AppEnv>();

videoV1Routes.openapi(postRoute, async (c) => {
  const body = c.req.valid("json");
  const availability = tierAvailability();
  if (!availability.available) return fail(c, 503, availability.code ?? "unsupported", availability.reason ?? "Video is not available on this computer.");
  if (!hasJobRunner(VIDEO_JOB_KIND)) return fail(c, 503, "unsupported", "Video is not available on this machine.");
  // No model named: the level's choice (docs/dev/choices.md, "What runs"), when installed; else Quick, the model that ran before a choice existed.
  const unnamed = body.model === undefined || body.model === "" || body.model === "video" ? unnamedJobModel("video", body.tier ?? "standard") : null;
  if (unnamed?.levelOff) return fail(c, 409, "level_off", unnamed.levelOff);
  const quality = qualityOfModelName(unnamed?.model ?? body.model);
  if (body.model === "detailed" || body.model === LTX25_MAX_NAMES.hyphenModel) return fail(c, 422, "retired_model", "The Detailed video model was retired. Use ltx25-q8 or ltx25-max.");
  if (!quality) return fail(c, 422, "unknown_model", "That video model is not one this computer has. Use quick, ltx25-q8 or ltx25-max.");
  if (body.audio_file !== undefined && (quality !== LTX25_MAX_NAMES.quality || body.image === undefined || body.end_image !== undefined)) return fail(c, 422, "audio_to_video_unsupported", "Audio-driven video needs ltx25-max with a start picture and no end picture.");
  const spec = VIDEO_SPECS[quality];
  const engine = engineOfQuality(quality);
  // VF-CAPS-01: the LTX-2.5 and H3 qualities are checked against the operation rows (video/caps.ts); Quick has none and keeps its own checks below.
  if (engine === "h3") {
    const h3Text = rowsOfEngine("h3").find((row) => row.operation === "clip_text")!;
    const refused = checkVideoInputs(h3Text, { engine, source_clip: body.source_video !== undefined || body.extend_seconds !== undefined || body.retake_from_seconds !== undefined });
    if (refused) return refusal(c, refused, "reference_unsupported");
    // Style files are not an operation input (the rows carry no field for them); the model listing says `loras.supported: false`.
    if (body.loras?.length) return fail(c, 422, "reference_unsupported", "MiniMax H3 cannot use household style files yet. Leave the styles out.");
  }
  if (body.end_image !== undefined && body.image === undefined) return fail(c, 422, "bad_image", "A last picture needs a first picture. Send image as well, or leave end_image out.");
  const editKind: Ltx25EditKind | null = body.extend_seconds !== undefined ? "extend" : body.retake_from_seconds !== undefined ? "retake" : null;
  if (body.tail_only !== undefined && body.source_video === undefined && editKind === null) return fail(c, 422, "bad_edit", "tail_only applies only to an extend or retake with source_video.");
  if (editKind !== null || body.source_video !== undefined) return await submitEdit(c, body, quality, editKind);
  if (!engine && body.image !== undefined && !spec.imageToVideo) return fail(c, 422, "reference_unsupported", "This video model cannot start from a picture. Use Quick or LTX-2.5.");
  if (!engine && body.end_image !== undefined && !spec.endImage) return fail(c, 422, "reference_unsupported", "This video model cannot end on a picture. Ask for an LTX-2.5 video to give both a first and a last picture, or send only the first picture.");
  const ltx25Lora = quality === "ltx25" || quality === LTX25_MAX_NAMES.quality ? ltx25LoraProfile(quality) : null;
  if (ltx25Lora && (body.loras ?? []).length > 0) {
    if (!ltx25Lora.supported) return fail(c, 422, "lora_unsupported", `${ltx25Lora.reason ?? "This video model takes no style files yet."} Leave the styles out, or ask for a Max video to use one.`);
    if ((body.loras ?? []).length > ltx25Lora.max) return fail(c, 422, "too_many_loras", LTX25_MAX_NAMES.promptError.replace("2", String(ltx25Lora.max)));
  }
  const requestedLevel = body.level ?? (quality === "h3" || quality === "h3stream" ? "standard" : quality === LTX25_MAX_NAMES.quality ? "max" : quality === "ltx25" ? (body.size === "768x448" || body.size === "448x768" ? "boost" : "standard") : "standard");
  const size = parseVideoSize(body.size, quality);
  if (typeof size === "string") return fail(c, 422, "bad_size", size);
  if ((quality === "h3" || quality === "h3stream") && requestedLevel !== "standard" && requestedLevel !== "boost") return fail(c, 422, "level_not_served", `MiniMax H3 does not serve ${requestedLevel} quality. Choose Standard or Boost quality.`);
  // Legacy outcome kept (API changes are additive): H3 lifts a short request up to its 4 s floor and makes it; a length past the row is refused below.
  let seconds = quality === "h3" || quality === "h3stream" ? Math.max(H3_MIN_SECONDS, body.seconds ?? 5) : body.seconds ?? (quality === "quick" ? VIDEO_MAX_SECONDS : 5);
  let audioPath: string | undefined;
  let anchorImagePath: string | undefined;
  if (body.anchor_image_path !== undefined) {
    if (!body.anchor_to_shot_1 || !(quality === "ltx25" || quality === LTX25_MAX_NAMES.quality)) return fail(c, 422, "bad_anchor", "An anchor picture needs anchor_to_shot_1 on an LTX-2.5 request.");
    try { anchorImagePath = resolveReadable(body.anchor_image_path, "The anchor picture"); }
    catch { return fail(c, 422, "bad_anchor", "The first shot picture is missing for anchoring."); }
  }
  let voicePath: string | undefined;
  if (body.voice_file !== undefined) {
    try {
      const sourceVoice = resolveReadable(body.voice_file, "The voice file");
      if (!/\.(wav|mp3|m4a)$/i.test(sourceVoice)) return fail(c, 422, "bad_voice", "Choose a WAV, MP3 or M4A file for the voice.");
      const ffprobe = await defaultToolbox.path("ffprobe", () => {});
      const probed = await probeFile(spawnRunner, ffprobe, sourceVoice);
      if (!probed.has_audio || probed.duration_s === null || probed.duration_s <= 0) return fail(c, 422, "bad_voice", "The voice file has no readable audio track or duration.");
      if (probed.duration_s > 10.5) return fail(c, 422, "bad_voice_duration", "The voice can be at most about 10 seconds, the longest a clip is.");
      voicePath = join(dataDir, "tmp", "video", `voice-${crypto.randomUUID()}${sourceVoice.toLowerCase().endsWith(".wav") ? ".wav" : sourceVoice.toLowerCase().endsWith(".mp3") ? ".mp3" : ".m4a"}`);
      mkdirSync(join(dataDir, "tmp", "video"), { recursive: true, mode: 0o700 });
      // A private copy, so the queued job cannot see the caller change or delete the file.
      writeFileSync(voicePath, new Uint8Array(await Bun.file(sourceVoice).arrayBuffer()), { mode: 0o600 });
    } catch (error) {
      if (error instanceof MediaPathError) return fail(c, 422, error.code, error.message);
      throw error;
    }
  }
  let requestedFrames: number | undefined;
  if (body.audio_file !== undefined) {
    if (!videoModelPaths(LTX25_MAX_NAMES.quality) || !existsSync(join(videoModelPaths(LTX25_MAX_NAMES.quality)!.modelDir, "diffusion_models", LTX25_MAX_NAMES.devTransformer.sourceFile))) return fail(c, 503, "not_installed", "The LTX-2.5 audio-to-video model part is not installed.");
    try {
      audioPath = resolveReadable(body.audio_file, "The audio file");
      if (!/\.(wav|mp3|m4a)$/i.test(audioPath)) return fail(c, 422, "bad_audio", "Choose a WAV, MP3 or M4A audio file.");
      const ffprobe = await defaultToolbox.path("ffprobe", () => {});
      const probed = await probeFile(spawnRunner, ffprobe, audioPath);
      if (!probed.has_audio || probed.duration_s === null || probed.duration_s <= 0) return fail(c, 422, "bad_audio", "The audio file has no readable audio track or duration.");
      if (probed.duration_s > 10.5) return fail(c, 422, "bad_audio_duration", `${LTX25_MAX_NAMES.devIssueName} clips are limited to about 10 seconds.`);
      seconds = probed.duration_s;
      requestedFrames = ltxSnapFrames(probed.duration_s, VIDEO_FPS);
      const sourcePath = audioPath;
      audioPath = join(dataDir, "tmp", "video", `audio-${crypto.randomUUID()}${sourcePath.toLowerCase().endsWith(".wav") ? ".wav" : sourcePath.toLowerCase().endsWith(".mp3") ? ".mp3" : ".m4a"}`);
      mkdirSync(join(dataDir, "tmp", "video"), { recursive: true, mode: 0o700 });
      // Replace the path with a private copy after probing so the queued job cannot observe caller changes.
      const bytes = await Bun.file(sourcePath).arrayBuffer();
      writeFileSync(audioPath, new Uint8Array(bytes), { mode: 0o600 });
    } catch (error) {
      if (error instanceof MediaPathError) return fail(c, 422, error.code, error.message);
      throw error;
    }
  }
  if (engine) {
    // The row of this operation at this size says which sizes, lengths and pictures it takes; a length outside it is refused, never lifted or clamped.
    const operation = operationOfInputs({ start_picture: body.image !== undefined, end_picture: body.end_image !== undefined });
    const selectedOperation = engine === LTX25_MAX_NAMES.quality && size.width === LTX25_MAX_NAMES.hdWidth ? "clip_film_shot" : operation;
    const row = rowForRequest(engine, selectedOperation, size);
    if (engine === LTX25_MAX_NAMES.quality && size.width === LTX25_MAX_NAMES.hdWidth && size.height === LTX25_MAX_NAMES.hdHeight && !maxVideoRecipe(engine, "clip_film_shot", `${size.width}x${size.height}`, 77_700_000_000)) return fail(c, 422, "input_not_supported", "Native HD Max is available only for film shots and enhance operations.");
    if (engine === "h3" && (!row || row.level !== requestedLevel)) return fail(c, 422, "level_not_served", `MiniMax H3 does not serve ${requestedLevel} quality for this request. Choose Standard or Boost quality.`);
    const refused = row ? checkVideoInputs(row, { engine, size, seconds, start_picture: body.image !== undefined, end_picture: body.end_image !== undefined }) : { code: "bad_size" as const, line: sizeRefusalLine(engine) };
    if (refused) return refusal(c, refused, "reference_unsupported");
  } else if (seconds > spec.maxSeconds) return fail(c, 422, "bad_seconds", `This clip is at most ${spec.maxSeconds} seconds on this computer.`);
  let image: Uint8Array | null = null;
  let endImage: Uint8Array | null = null;
  // Any picture can start (or end) a clip: the Stack does not judge where it came from. The age and surface gate is the caller's (Home) and stays outside this file.
  for (const [name, value] of [["image", body.image], ["end_image", body.end_image]] as const) {
    if (value === undefined) continue;
    const bytes = decodeImage(value);
    if (!bytes) return fail(c, 422, "bad_image", `The ${name === "image" ? "picture" : "last picture"} could not be read. Send a PNG, JPEG or WebP as base64.`);
    if (bytes.length > VIDEO_MAX_REFERENCE_BYTES) return fail(c, 413, "too_large", `The ${name === "image" ? "picture" : "last picture"} is larger than ${VIDEO_MAX_REFERENCE_BYTES / 1024 / 1024} MB.`);
    if (!looksLikePicture(bytes)) return fail(c, 422, "bad_image", `The ${name === "image" ? "picture" : "last picture"} could not be read. Send a PNG, JPEG or WebP as base64.`);
    if (name === "image") image = bytes; else endImage = bytes;
  }
  let loras;
  try { loras = await resolveLoras((body.loras ?? []).map((entry) => ({ id: entry.id, ...(entry.strength !== undefined ? { strength: entry.strength } : {}) })), body.audience ?? "all-ages", spec.loraBase as LoraBase); } catch (error) {
    if (error instanceof LoraError) return fail(c, error.status === 404 ? 422 : error.status, error.code, error.message);
    throw error;
  }
  // VIDEO-LORA-05: the file is checked against the installed pack's own transformer, so a file whose layers do not fit it (a LoRA made for another shape, or a LoRA saved with other layer names) is refused here in plain words and never reaches a runtime that would ignore it silently.
  if (ltx25Lora && loras.length > 0) {
    const transformer = ltx25PackTransformer(quality as "ltx25" | typeof LTX25_MAX_NAMES.quality);
    for (const lora of transformer ? loras : []) {
      if (!lora.keys) continue;
      let fit;
      try { fit = matchLtxLoraToPack(lora.keys, transformer!); } catch (error) { if (error instanceof LoraError) return fail(c, 503, "not_installed", "The video model's files could not be read. Check the model in Settings, Models and storage."); throw error; }
      if (fit.matched === 0) return fail(c, 422, "lora_keys_unsupported", `"${lora.record.name}" has no layer that fits this video model (${fit.shapeMismatch > 0 ? "its layers are a different size" : "its layer names are not the ones the model has"}), so it would change nothing. ${LTX25_MAX_NAMES.wrongLora}`);
      if (fit.shapeMismatch > 0) return fail(c, 422, "wrong_base_model", `"${lora.record.name}" was made for a different size of video model (${fit.shapeMismatch} of its layers do not fit). ${LTX25_MAX_NAMES.wrongLora}`);
    }
  }
  const loraMode = ltx25Lora ? ltx25LoraMode(quality as "ltx25" | typeof LTX25_MAX_NAMES.quality) : null;
  const loraAdmit = loraMode ? ltx25LoraAdmitBytes(loraMode, loras.map((lora) => lora.record.bytes)) : 0;
  const seed = body.seed ?? Math.floor(Math.random() * 2 ** 32);
  const frames = (quality === "ltx25" || quality === LTX25_MAX_NAMES.quality) ? ltxSnapFrames(seconds, VIDEO_FPS) : seconds * VIDEO_FPS + 1;
  const loraIds = loras.map((lora) => lora.record.id);
  const basePeak = quality === LTX25_MAX_NAMES.quality ? ltx25MaxPeakBytes(image !== null, `${size.width}x${size.height}`) : quality === "ltx25" ? ltx25PeakBytes(size.width, size.height, seconds * VIDEO_FPS + 1, image !== null) : undefined;
  if (quality === "h3" || quality === "h3stream") {
    const chosen = videoRecipe("h3", requestedLevel, operationOfInputs({ start_picture: image !== null, end_picture: endImage !== null }), `${size.width}x${size.height}`, VIDEO_SPECS[quality].peakBytes, quality);
    if (!chosen) return fail(c, 422, "level_not_served", `MiniMax H3 does not serve ${requestedLevel} quality for this request. Choose Standard or Boost quality.`);
    const h3Paths = videoModelPaths(quality);
    // Legacy outcome kept: a missing turbo adapter runs the pack's no-adapter recipe for the level (12 steps) instead of refusing; not_installed only when nothing can run.
    const installed = (id: string) => !!h3Paths && existsSync(join(h3Paths.modelDir, `loras/${id}.safetensors`));
    const runnable = videoRecipe("h3", requestedLevel, operationOfInputs({ start_picture: image !== null, end_picture: endImage !== null }), `${size.width}x${size.height}`, VIDEO_SPECS[quality].peakBytes, quality, installed);
    if (!runnable) return fail(c, 503, "not_installed", "The fast-draft adapter for MiniMax H3 is not installed. An admin can install it in Settings, AI and models, or ask for Boost quality.");
  }
  const peak = basePeak === undefined ? undefined : basePeak + loraAdmit;
  if (peak !== undefined && peak > ltx25MaxCapBytes(`${size.width}x${size.height}`)) return fail(c, 422, "lora_too_large", "These styles are too large to run with this clip on this computer. Use a smaller style, or only one.");
  const priorTake = body.take_of ? readTake(body.take_of) : null;
  if (body.take_of && !readResult(body.take_of) && !priorTake) return fail(c, 409, "not_available", "The clip you want another take of could not be found.");
  return await runClip(c, body, quality, { prompt: body.prompt, negativePrompt: body.negative_prompt ?? null, image, endImage, ...(audioPath ? { audioFile: audioPath } : {}), width: size.width, height: size.height, frames: requestedFrames ?? frames, seed, loras: loras.map((lora) => [lora.path, lora.strength]), loraIds, quality, level: body.take_level ?? requestedLevel, ...(body.keep_context !== undefined ? { keepContext: body.keep_context } : {}), ...(body.lipsync || voicePath || body.spoken_lines ? { lipsync: true } : {}), ...(voicePath ? { voiceFile: voicePath } : {}), ...(body.spoken_lines ? { spokenLines: body.spoken_lines } : {}), ...(body.mouth ? { mouth: body.mouth } : {}), ...(body.anchor_to_shot_1 ? { anchorToShot1: true } : {}), ...(anchorImagePath ? { anchorImagePath } : {}), ...(body.keep_latents ? { keepLatents: true } : {}), ...(body.take_recipe_steps ? { takeRecipeSteps: body.take_recipe_steps } : {}), preview: body.preview !== false, ...(body.roles ? { roles: body.roles } : {}), ...(body.prompt_writer ? { promptWriter: body.prompt_writer } : {}), ...(body.prompt_hints ? { promptHints: body.prompt_hints } : {}), ...(body.route ? { route: body.route } : {}), ...(body.take_of ? { takeOf: body.take_of } : {}), ...(body.take_facts ? { takeFacts: body.take_facts } : {}), ...(body.receiptRecipe ? { receiptRecipe: body.receiptRecipe } : {}) }, { size: `${size.width}x${size.height}`, seconds: requestedFrames ? (requestedFrames - 1) / VIDEO_FPS : seconds, mode: image ? "image-to-video" : "text-to-video", level: body.take_level ?? requestedLevel, ...(loraMode && loras.length > 0 ? { lora_mode: loraMode, lora_admit_bytes: loraAdmit } : {}), ...(loras.some((lora) => lora.warnings.length > 0) ? { lora_warnings: loras.flatMap((lora) => lora.warnings) } : {}) }, peak);
});

videoV1Routes.openapi(restyleRoute, async (c) => {
  const body = c.req.valid("json");
  const refuse = (error: string) => fail(c, 422, "ic_lora_refused", error);
  if (body.model !== undefined && body.model !== "ltx25-max") return refuse("IC-LoRA video is Max only. Choose ltx25-max.");
  if (typeof body.strength !== "number" || !Number.isFinite(body.strength) || body.strength < 0 || body.strength > 2) return refuse("The IC-LoRA strength is outside 0 to 2. Choose a strength in that range.");
  if (!body.prompt.trim()) return refuse("The prompt is empty. Write a description of the restyled video.");
  const availability = tierAvailability();
  if (!availability.available) return fail(c, 503, availability.code ?? "unsupported", availability.reason ?? "Video is not available on this computer.");
  if (!hasJobRunner(VIDEO_JOB_KIND)) return fail(c, 503, "unsupported", "Video is not available on this machine.");
  let sourcePath: string;
  let sourceIsResult = false;
  try {
    if (isJobId(body.source)) {
      if (!readResult(body.source)) return refuse("The source clip is missing. Choose a finished video job or an allowed media path.");
      sourcePath = videoPath(body.source);
      sourceIsResult = true;
    } else sourcePath = resolveReadable(body.source, "The source clip");
  } catch (error) {
    if (error instanceof MediaPathError) return refuse("The source clip is missing or unreadable. Choose a finished video job or a path in a declared media folder.");
    throw error;
  }
  try {
    if (editRuntime.toolbox.installed("ffprobe")) {
      const ffprobe = await editRuntime.toolbox.path("ffprobe", () => {});
      const facts = await probeSource(ffprobe, sourcePath, editRuntime.run);
      if (!facts.hasVideo || facts.frames <= 0) return refuse("The source clip is missing or unreadable. Choose a readable video clip.");
      if (facts.frames > 241 || facts.frames / (facts.fps || 24) > 10.01) return refuse("The source is over 10 seconds (241 frames). Trim it to 10 seconds or less.");
    }
  } catch (error) {
    if (error instanceof EditSourceError) return refuse("The source clip is missing or unreadable. Choose a readable video clip.");
    throw error;
  }
  const record = getLora(body.lora);
  const loraFile = loraPath(body.lora);
  if (!record || !existsSync(loraFile)) return refuse("The IC-LoRA was not found in the installed-LoRA store. Install it or choose an installed IC-LoRA id.");
  const stat = statSync(loraFile);
  if (stat.size !== record.bytes || (Math.floor(stat.mtimeMs) !== record.mtime_ms && await sha256OfFile(loraFile) !== record.sha256)) return refuse("The installed IC-LoRA file changed or is incomplete. Install it again, then retry.");
  const strength = body.strength ?? 1;
  const seed = body.seed ?? Math.floor(Math.random() * 2 ** 32);
  const runBody = { prompt: body.prompt, timeout_ms: body.timeout_ms, tier: body.tier, quiet_seconds: body.quiet_seconds, quiet_max_wait_seconds: body.quiet_max_wait_seconds } as z.infer<typeof VideoRequestSchema>;
  return await runClip(c, runBody, LTX25_MAX_NAMES.quality, { prompt: body.prompt, negativePrompt: null, image: null, endImage: null, width: 1024, height: 576, frames: 121, seed, loras: [], loraIds: [body.lora], quality: LTX25_MAX_NAMES.quality, icLora: { sourcePath, sourceIsResult, loraPath: loraFile, loraId: body.lora, strength, conditioning: body.conditioning, audio: true }, ...(body.route ? { route: body.route } : {}) }, { size: "1024x576", seconds: 5, mode: "ic_lora" }, LTX25_ICLORA_PEAK_BYTES);
});

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b) || String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
/** The installed Ingredients adapter, or null. */
function findIngredientsLora() {
  return listLoras().find((record) => `${record.name} ${record.source_url ?? ""}`.toLowerCase().includes("ic-lora-ingredients")) ?? null;
}

videoV1Routes.openapi(ingredientsRoute, async (c) => {
  const form = c.req.valid("form");
  const bad = (error: string, code = "bad_request") => fail(c, 400, code, error);
  const raw = form.sheet === undefined ? [] : Array.isArray(form.sheet) ? form.sheet : [form.sheet];
  const sheets = raw.filter((value): value is File => value instanceof File);
  if (sheets.length !== raw.length || sheets.length < 1 || sheets.length > LTX25_INGREDIENTS_MAX_SHEETS) return bad(`Send one or two reference sheets as PNG files in the sheet field (you sent ${raw.length}). Send one or two and try again.`, "bad_sheets");
  const prompt = form.prompt.trim();
  if (!prompt || prompt.length > INGREDIENTS_MAX_PROMPT_CHARS) return bad(`The prompt must be 1 to ${INGREDIENTS_MAX_PROMPT_CHARS} characters. Shorten it or write one, then try again.`, "bad_prompt");
  const seconds = form.seconds === undefined || form.seconds === "" ? LTX25_INGREDIENTS_MAX_SECONDS : Number(form.seconds);
  if (!Number.isInteger(seconds) || seconds < LTX25_INGREDIENTS_MIN_SECONDS || seconds > LTX25_INGREDIENTS_MAX_SECONDS) return bad(`The length must be a whole number of seconds from ${LTX25_INGREDIENTS_MIN_SECONDS} to ${LTX25_INGREDIENTS_MAX_SECONDS}. Choose one in that range.`, "bad_seconds");
  const seedGiven = form.seed !== undefined && form.seed !== "";
  const seed = seedGiven ? Number(form.seed) : Math.floor(Math.random() * 2 ** 32);
  if (!Number.isInteger(seed) || seed < 0 || seed > 4_294_967_295) return bad("The seed must be a whole number from 0 to 4294967295. Send one in that range or leave it out.");
  const timeoutGiven = form.timeout_ms !== undefined && form.timeout_ms !== "";
  const timeout = timeoutGiven ? Number(form.timeout_ms) : undefined;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_WAIT_MS)) return bad(`timeout_ms must be a whole number of milliseconds up to ${MAX_WAIT_MS}. Send one in that range or leave it out.`);
  const bytes: Uint8Array[] = [];
  for (const [i, file] of sheets.entries()) {
    if (file.size > VIDEO_MAX_REFERENCE_BYTES) return fail(c, 413, "too_large", `Sheet ${i + 1} is larger than ${VIDEO_MAX_REFERENCE_BYTES / 1024 / 1024} MB. Send a smaller PNG.`);
    const data = new Uint8Array(await file.arrayBuffer());
    const size = pngSize(data);
    if (!size) return bad(`Sheet ${i + 1} is not a PNG file. Send each reference sheet as a ${LTX25_INGREDIENTS_WIDTH}x${LTX25_INGREDIENTS_HEIGHT} PNG.`, "bad_sheets");
    if (size.width !== LTX25_INGREDIENTS_WIDTH || size.height !== LTX25_INGREDIENTS_HEIGHT) return bad(`Sheet ${i + 1} is ${size.width}x${size.height}. Each reference sheet must be exactly ${LTX25_INGREDIENTS_WIDTH}x${LTX25_INGREDIENTS_HEIGHT}; resize it and try again.`, "bad_sheets");
    bytes.push(data);
  }
  const availability = tierAvailability();
  if (!availability.available) return fail(c, 503, availability.code ?? "unsupported", availability.reason ?? "Video is not available on this computer.");
  if (!hasJobRunner(VIDEO_JOB_KIND)) return fail(c, 503, "unsupported", "Video is not available on this machine.");
  const record = findIngredientsLora();
  const missing = `The Ingredients adapter ${INGREDIENTS_ADAPTER_FILE} is not installed. An admin can install it into the video style library (POST /v1/videos/loras/install, base ltx-2.5, with a name that contains ${INGREDIENTS_ADAPTER_FILE}), then try again.`;
  if (!record) return fail(c, 409, "ic_lora_missing", missing);
  const loraFile = loraPath(record.id);
  if (!existsSync(loraFile)) return fail(c, 409, "ic_lora_missing", missing);
  const stat = statSync(loraFile);
  if (stat.size !== record.bytes || (Math.floor(stat.mtimeMs) !== record.mtime_ms && await sha256OfFile(loraFile) !== record.sha256)) return fail(c, 409, "ic_lora_changed", `The installed Ingredients adapter ${INGREDIENTS_ADAPTER_FILE} changed or is incomplete. Install it again, then retry.`);
  const frames = ltx25IngredientsFrames(seconds);
  const runBody = { prompt, timeout_ms: timeout, audience: form.audience } as z.infer<typeof VideoRequestSchema>;
  return await runClip(c, runBody, LTX25_MAX_NAMES.quality, { prompt, negativePrompt: null, image: null, endImage: null, width: LTX25_INGREDIENTS_WIDTH, height: LTX25_INGREDIENTS_HEIGHT, frames, seed, loras: [], loraIds: [record.id], quality: LTX25_MAX_NAMES.quality, ...(form.route_name && form.route_reason ? { route: { name: form.route_name, reason: form.route_reason } } : {}), ingredients: { sheets: bytes, loraPath: loraFile, loraId: record.id } }, { size: `${LTX25_INGREDIENTS_WIDTH}x${LTX25_INGREDIENTS_HEIGHT}`, seconds, mode: "ic_lora" }, LTX25_INGREDIENTS_PEAK_BYTES);
});

/** The queue check, the memory verdict, the stash, the job and the wait: one definition for a made clip and for an edit of one. */
async function runClip(c: Context, body: z.infer<typeof VideoRequestSchema>, quality: VideoQuality, clip: StashedClip, jobFields: Record<string, unknown>, peakBytes: number | undefined) {
  if (!videoGen.hasModels(quality)) return fail(c, 503, "not_installed", quality === LTX25_MAX_NAMES.quality ? "The LTX-2.5 Max video model is not installed yet. An admin can install it in Settings, Models and storage, then try again." : quality === "ltx25" ? "The LTX-2.5 video model is not installed yet. An admin can install it in Settings, Models and storage, then try again." : "The video model is not installed yet. Install it from Home's Engines page, then try again.");
  if (activeClips() >= VIDEO_QUEUE_MAX) return fail(c, 429, "queue_full", `${VIDEO_QUEUE_MAX} clips are already waiting. Try again when one finishes.`);
  const verdict = governorDecides(body.tier) ? { ok: true as const } : await memoryVerdict(quality, peakBytes);
  if (!verdict.ok) return fail(c, 503, verdict.kind === "disk" ? "disk" : "no_memory", verdict.reason, undefined, verdict.kind);
  const token = crypto.randomUUID();
  const warned = Array.isArray(jobFields.lora_warnings) ? { lora_warnings: jobFields.lora_warnings } : {};
  stashClip(token, clip);
  const submitted = submitJob({ caller: admissionCaller(c), kind: VIDEO_JOB_KIND, role: "video", input: { token, ...jobFields, ...adultInput(body.audience), seed: clip.seed, quality, lora_ids: clip.loraIds, ...tierInput(body.tier), ...(body.quiet_seconds !== undefined ? { quiet_seconds: body.quiet_seconds } : {}), ...(body.quiet_max_wait_seconds !== undefined ? { quiet_max_wait_seconds: body.quiet_max_wait_seconds } : {}) } });
  if ("refused" in submitted) { unstashClip(token); return fail(c, 503, submitted.code ?? "unsupported", submitted.reason); }
  const settled = await waitForJob(submitted.job.id, body.timeout_ms ?? DEFAULT_WAIT_MS);
  const created = Math.floor(new Date(submitted.job.createdAt).getTime() / 1000);
  if (!settled || settled.state === "queued" || settled.state === "running" || settled.state === "stalled") return reply(c, { created, job: submitted.job.id, data: [], ...warned }, 202);
  if ((settled.state === "cancelled" && settled.status === PAUSED_LOW_MEMORY) || (settled.state === "failed" && settled.status === STOPPED_FOR_MEMORY_MAX)) return fail(c, 503, MEMORY_CANCELLED_CODE, settled.reason ?? "Paused: this computer is low on memory.", settled.id);
  if (settled.state === "cancelled") return fail(c, 499, "cancelled", "The clip was cancelled.", settled.id);
  if (settled.state === "failed" && settled.status === "never_fits") return fail(c, 503, "never_fits", settled.reason ?? "This is too big for this computer even with everything else paused.", settled.id);
  if (settled.state === "failed" && settled.status === "no_memory") return fail(c, 503, "no_memory", settled.reason ?? "There was not enough free memory.", settled.id);
  if (settled.state !== "done") {
    const failure = videoFailure(settled.id);
    return fail(c, failure?.status ?? 500, failure?.code ?? "failed", failure?.message ?? settled.reason ?? "The clip failed.", settled.id);
  }
  const meta = readResult(settled.id);
  if (!meta) return fail(c, 500, "expired", "The clip is no longer held. Make it again.", settled.id);
  return reply(c, { created, job: settled.id, data: [entry(meta)], ...warned }, 200);
}

/**
 * LTX25-EDIT-01: extend or retake a source clip. Every refusal is a plain 422 before anything is stashed or queued; the source is probed here
 * when the media service's ffprobe is already on this computer (else the job probes it, and a refusal then is the job's `code`).
 */
async function submitEdit(c: Context, body: z.infer<typeof VideoRequestSchema>, quality: VideoQuality, kind: Ltx25EditKind | null) {
  const availabilityProblem = (): ReturnType<typeof fail> | null => {
    if (body.extend_seconds !== undefined && body.retake_from_seconds !== undefined) return fail(c, 422, "bad_edit", "Ask for one edit at a time: extend_seconds adds time after the clip, retake_from_seconds regenerates it from a second on. Send only one.");
    if (body.source_video === undefined || kind === null) return fail(c, 422, "bad_edit", "An edit needs the clip and what to do with it: send source_video with either extend_seconds or retake_from_seconds.");
    if (quality !== LTX25_MAX_NAMES.quality) return fail(c, 422, "edit_unsupported", `Only the Max video model extends or retakes a clip. Send model ${LTX25_MAX_NAMES.oldQualityName}, or make a new clip.`);
    if (!ltx25MaxEditSupported()) return fail(c, 422, "edit_unsupported", "This computer's Max video engine cannot extend or retake a clip yet. Update Home and the Stack, then try again.");
    if (body.image !== undefined || body.end_image !== undefined || body.size !== undefined || body.seconds !== undefined) return fail(c, 422, "bad_edit", "An extend or a retake takes the clip's own picture and size: leave out image, end_image, size and seconds (use extend_seconds or retake_from_seconds for the length).");
    if ((body.loras ?? []).length > 0) return fail(c, 422, "lora_unsupported", "This video model takes no style files yet. Leave the styles out.");
    return null;
  };
  const problem = availabilityProblem();
  if (problem) return problem;
  const editKind = kind!;
  let sourcePath: string;
  try { sourcePath = ownResultVideo(body.source_video) ?? resolveReadable(body.source_video, "The source clip"); } catch (error) {
    if (error instanceof MediaPathError) return fail(c, 422, error.code === "path_not_found" ? "source_not_found" : error.code, error.message);
    throw error;
  }
  const seconds = (editKind === "extend" ? body.extend_seconds : body.retake_from_seconds)!;
  let size: string | null = null;
  let sourceFrames = 0;
  try {
    if (editRuntime.toolbox.installed("ffprobe")) {
      const ffprobe = await editRuntime.toolbox.path("ffprobe", () => {});
      const plan = planSource(await probeSource(ffprobe, sourcePath, editRuntime.run));
      checkEdit(editKind, plan, seconds);
      size = plan.size; sourceFrames = plan.frames;
    }
  } catch (error) {
    if (error instanceof EditSourceError) return fail(c, error.status, error.code, error.message);
    throw error;
  }
  const seed = body.seed ?? Math.floor(Math.random() * 2 ** 32);
  const [width, height] = (size ?? LTX25_MAX_EDIT_MEASURED[0]!.size).split("x").map(Number) as [number, number];
  if (body.tail_only !== undefined && (size && body.tail_only > sourceFrames)) return fail(c, 422, "bad_tail_only", "tail_only cannot exceed the source clip's frame count.");
  return await runClip(c, body, quality, { prompt: body.prompt, negativePrompt: body.negative_prompt ?? null, image: null, endImage: null, width, height, frames: sourceFrames, seed, loras: [], loraIds: [], quality, preview: body.preview !== false, edit: { kind: editKind, sourcePath, seconds, ...(body.tail_only !== undefined ? { tailOnly: body.tail_only } : {}) }, ...(body.route ? { route: body.route } : {}) }, { size: size ?? "", seconds: Math.round(seconds), mode: editKind, edit: editKind }, ltx25EditAdmitBytes(editKind, size));
}

videoV1Routes.openapi(getRoute, (c) => {
  const id = c.req.valid("param").job;
  const job = getJob(id);
  // A finished clip whose files are gone (Home deleted them, or a day passed) is gone, not "done with nothing".
  if (job && job.kind === VIDEO_JOB_KIND && !(job.state === "done" && !readResult(id))) return reply(c, isAdultClip(id, job.input) && !fullViewAllowed((n) => c.req.header(n)) ? redactStatus(statusOf(job)) : statusOf(job), 200);
  // After a restart the job record is gone but a finished clip is still on disk.
  const meta = readResult(id);
  if (meta) { const status = { job: id, state: "done", phase: "ready", progress: 100, phase_progress: null, ...liveFields(id, false), position: null, error: null, code: null, data: [entry(meta)] }; return reply(c, meta.audience === "adult" && !fullViewAllowed((n) => c.req.header(n)) ? redactStatus(status) : status, 200); }
  return fail(c, 404, "unknown_job", "No such clip: it expired after a day, was deleted, or never existed.");
});

export function fileResponse(c: Context, path: string, type: string, range: string | undefined): Response {
  const size = statSync(path).size;
  const headers: Record<string, string> = { "content-type": type, "cache-control": "no-store", "accept-ranges": "bytes" };
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (match && (match[1] !== "" || match[2] !== "")) {
    let start = match[1] === "" ? size - Number(match[2]) : Number(match[1]);
    let end = match[1] === "" || match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
    start = Math.max(0, start); end = Math.max(start, end);
    if (start >= size) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
    return new Response(Bun.file(path).slice(start, end + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) } });
  }
  void c;
  return new Response(Bun.file(path), { status: 200, headers: { ...headers, "content-length": String(size) } });
}

videoV1Routes.openapi(videoFileRoute, (c) => {
  const id = c.req.valid("param").job;
  if (!isJobId(id) || !existsSync(videoPath(id)) || hiddenFromCaller(c, id)) return fail(c, 404, "expired", "That clip is gone: results are kept for a day, or Home deleted it. Make it again.") as never;
  return fileResponse(c, videoPath(id), "video/mp4", c.req.header("range")) as never;
});
videoV1Routes.openapi(previewFileRoute, (c) => {
  const id = c.req.valid("param").job;
  const path = isJobId(id) ? videoPreviewPath(id) : null;
  if (!path || !existsSync(path) || hiddenFromCaller(c, id)) return fail(c, 404, "no_preview", "There is no preview for that clip: the motion is not finished yet, none was asked for, or the clip is done.") as never;
  return fileResponse(c, path, "image/jpeg", undefined) as never;
});
videoV1Routes.openapi(posterFileRoute, (c) => {
  const id = c.req.valid("param").job;
  if (!isJobId(id) || !existsSync(posterPath(id)) || hiddenFromCaller(c, id)) return fail(c, 404, "expired", "That poster is gone: results are kept for a day, or Home deleted it.") as never;
  return fileResponse(c, posterPath(id), "image/jpeg", undefined) as never;
});

videoV1Routes.openapi(receiptFileRoute, (c) => {
  const id = c.req.valid("param").job;
  const receipt = isJobId(id) && existsSync(videoPath(id)) && !hiddenFromCaller(c, id) ? readReceipt(id) : null;
  if (!receipt) return fail(c, 404, "no_receipt", "There is no receipt for that clip: it is gone, or it was made before receipts. Make it again to get one.") as never;
  c.header("cache-control", "no-store");
  return c.json(receipt as Record<string, unknown>, 200) as never;
});

function messagesFailure<T extends Context>(c: T, error: unknown) {
  if (error instanceof MessagesError) return fail(c, error.code === "no_ffmpeg" ? 503 : error.code === "failed" ? 500 : 422, error.code, error.message);
  throw error;
}
function safeDecode(value: string | undefined): string | undefined { try { return value === undefined ? undefined : decodeURIComponent(value); } catch { return value; } }
const cleanTitle = (title: string | undefined): string => (title ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120) || "MaiPai video";
const MESSAGES_UPLOAD_MAX = 100 * 1024 * 1024;
const messagesInFlight = new Map<string, Promise<unknown>>();

videoV1Routes.openapi(messagesFileRoute, async (c) => {
  const id = c.req.valid("param").job;
  if (!isJobId(id) || !existsSync(videoPath(id)) || hiddenFromCaller(c, id)) return fail(c, 404, "expired", "That clip is gone: results are kept for a day, or Home deleted it. Make it again.") as never;
  if (!existsSync(messagesPath(id))) {
    try {
      const running = messagesInFlight.get(id) ?? makeMessagesCopy(videoPath(id), messagesPath(id), cleanTitle(c.req.valid("query").title), videoGenRoot()).finally(() => messagesInFlight.delete(id));
      messagesInFlight.set(id, running);
      await running;
    } catch (error) { return messagesFailure(c, error) as never; }
  }
  return fileResponse(c, messagesPath(id), "video/mp4", c.req.header("range")) as never;
});

videoV1Routes.openapi(messagesConvertRoute, async (c) => {
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > MESSAGES_UPLOAD_MAX) return fail(c, 413, "too_large", "The clip is larger than 100 MB.") as never;
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > MESSAGES_UPLOAD_MAX) return fail(c, 413, "too_large", "The clip is larger than 100 MB.") as never;
  const work = join(dataDir, "tmp", "video", `messages-${crypto.randomUUID()}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(work, "in.mp4"), bytes);
    await makeMessagesCopy(join(work, "in.mp4"), join(work, "out.mp4"), cleanTitle(safeDecode(c.req.valid("header")["x-title"])), videoGenRoot());
    const out = new Uint8Array(await Bun.file(join(work, "out.mp4")).arrayBuffer());
    for (const [name, value] of Object.entries(RoleReplyHeaders.parse(identityHeaders(null)))) c.header(name, value);
    return c.body(out, 200, { "content-type": "video/mp4", "cache-control": "no-store" }) as never;
  } catch (error) { return messagesFailure(c, error) as never; } finally { rmSync(work, { recursive: true, force: true }); }
});

videoV1Routes.openapi(animatedConvertRoute, async (c) => {
  const query = c.req.valid("query");
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > MESSAGES_UPLOAD_MAX) return fail(c, 413, "too_large", "The clip is larger than 100 MB. Choose a smaller clip, then try again.") as never;
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length === 0) return fail(c, 400, "missing_body", "Send an mp4 file in the request body, then try again.") as never;
  if (bytes.length > MESSAGES_UPLOAD_MAX) return fail(c, 413, "too_large", "The clip is larger than 100 MB. Choose a smaller clip, then try again.") as never;
  const work = join(dataDir, "tmp", "video", `animated-${crypto.randomUUID()}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(work, "in.mp4"), bytes);
    await makeAnimated(join(work, "in.mp4"), join(work, `out.${query.format}`), query.format, query, videoGenRoot());
    const out = new Uint8Array(await Bun.file(join(work, `out.${query.format}`)).arrayBuffer());
    for (const [name, value] of Object.entries(RoleReplyHeaders.parse(identityHeaders(null)))) c.header(name, value);
    return c.body(out, 200, { "content-type": query.format === "gif" ? "image/gif" : "image/webp", "cache-control": "no-store" }) as never;
  } catch (error) {
    if (error instanceof AnimatedError) return fail(c, error.code === "no_ffmpeg" ? 503 : error.code === "failed" ? 422 : error.code === "too_large" ? 413 : 422, error.code, error.message) as never;
    throw error;
  } finally { rmSync(work, { recursive: true, force: true }); }
});

videoV1Routes.openapi(deleteRoute, (c) => {
  const id = c.req.valid("param").job;
  const job = getJob(id);
  if (job && job.kind === VIDEO_JOB_KIND && (job.state === "queued" || job.state === "running" || job.state === "stalled")) { cancelJob(id); unstashClip(String((job.input as { token?: string } | null)?.token ?? "")); return reply(c, { job: id, state: "cancelled" }, 200); }
  if (deleteResult(id)) return reply(c, { job: id, state: "deleted" }, 200);
  if (job && job.kind === VIDEO_JOB_KIND) return reply(c, { job: id, state: job.state === "failed" ? "failed" : "deleted" }, 200);
  return fail(c, 404, "unknown_job", "No such clip.");
});
