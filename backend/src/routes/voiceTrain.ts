import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { readFileSync } from "@/lib/fs";
import { admissionCaller } from "@/lib/admissionCaller";
import { cancelJob, getJob, hasJobRunner, listJobs, submitJob, type Job } from "@/lib/jobs";
import { requestRole } from "@/lib/supervisor";

import { voiceConversionInstalled } from "@/speech/voiceConversion";
import { DATASET_ID, datasetReferencePath, deleteDataset, prepareClips, readDataset, realPrepDeps } from "@/speech/clipPrep";
import { PHASE_LABELS, VOICE_TRAIN_JOB_KIND, converterFile, deleteConverter, listConverters, readConverter, trainingFailure, trainingStage } from "@/speech/voiceTraining";

const MAX_CLIPS = 40, MAX_CLIP_BYTES = 60 * 1024 * 1024;
const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const PrepSchema = z.object({ dataset: z.string(), pieces: z.number().int(), reference_seconds: z.number(), reference_text: z.string(), clean_seconds: z.number(), needed_seconds: z.number(), more_seconds: z.number(), enough: z.boolean(), isolated: z.boolean(), skipped: z.number().int() });
const TrainStatus = z.object({ job: z.string(), state: z.string(), phase: z.string(), stage_label: z.string().nullable(), progress: z.number(), error: z.string().nullable(), code: z.string().nullable(), result: z.object({ epochs: z.number().int(), checkpoints: z.array(z.object({ epoch: z.number().int() })), bytes: z.number().int() }).nullable() });
export const voiceTrainRoutes = apiRouter<AppEnv>();
const fail = (c: any, status: number, code: string, error: string) => c.json({ error, code }, status);

const prepare = createRoute({ method: "post", path: "/prepare", tags: ["Voice making"], summary: "Prepare recordings for a made voice", description: "Multipart form: one or more `file` fields (any audio), and `isolate` (`true` keeps only the voice and drops music and noise). Splits the speech at pauses, reads each piece's words, builds a 3 to 30 s reference with its exact words and counts the clean speech. Returns a dataset id for training.", request: { body: { content: { "multipart/form-data": { schema: z.object({ file: z.any(), isolate: z.string().optional() }) } } } }, responses: { 200: { content: { "application/json": { schema: PrepSchema } }, description: "The prepared dataset." }, 422: { content: { "application/json": { schema: ErrorSchema } }, description: "No readable speech." } } });
const datasetGet = createRoute({ method: "get", path: "/prepare/{id}", tags: ["Voice making"], summary: "A prepared dataset", request: { params: z.object({ id: z.string() }) }, responses: { 200: { content: { "application/json": { schema: PrepSchema } }, description: "The dataset." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown dataset." } } });
const datasetDelete = createRoute({ method: "delete", path: "/prepare/{id}", tags: ["Voice making"], summary: "Delete a prepared dataset", request: { params: z.object({ id: z.string() }) }, responses: { 200: { content: { "application/json": { schema: z.object({ deleted: z.boolean() }) } }, description: "Deleted." } } });
const referenceGet = createRoute({ method: "get", path: "/prepare/{id}/reference", tags: ["Voice making"], summary: "The built reference clip (WAV, 24 kHz mono)", request: { params: z.object({ id: z.string() }) }, responses: { 200: { content: { "audio/wav": { schema: z.any() } }, description: "The reference." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "No reference." } } });
const train = createRoute({ method: "post", path: "/train", tags: ["Voice making"], summary: "Train a converter for a made voice", description: "Starts a training job on a prepared dataset. Poll `GET /v1/voice/train/{job}`; when done, download the model and index and attach them to the voice.", request: { body: { content: { "application/json": { schema: z.object({ dataset: z.string() }) } } } }, responses: { 202: { content: { "application/json": { schema: TrainStatus } }, description: "Started." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown dataset." }, 503: { content: { "application/json": { schema: ErrorSchema } }, description: "Not installed or busy." } } });
const trainList = createRoute({ method: "get", path: "/train", tags: ["Voice making"], summary: "Finished converters", responses: { 200: { content: { "application/json": { schema: z.object({ converters: z.array(z.object({ job: z.string(), epochs: z.number().int(), bytes: z.number().int(), created: z.string() })) }) } }, description: "Converters kept on this Stack." } } });
const trainStatus = createRoute({ method: "get", path: "/train/{job}", tags: ["Voice making"], summary: "Training progress and result", request: { params: z.object({ job: z.string() }) }, responses: { 200: { content: { "application/json": { schema: TrainStatus } }, description: "Job state." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown job." } } });
const trainCancel = createRoute({ method: "delete", path: "/train/{job}", tags: ["Voice making"], summary: "Stop a training or delete its converter", request: { params: z.object({ job: z.string() }) }, responses: { 200: { content: { "application/json": { schema: z.object({ job: z.string(), state: z.string() }) } }, description: "Stopped or deleted." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown job." } } });
const trainFile = createRoute({ method: "get", path: "/train/{job}/{kind}", tags: ["Voice making"], summary: "Download a converter's model or index", description: "`kind` is `model` or `index`. `?epoch=N` picks a saved checkpoint instead of the last one.", request: { params: z.object({ job: z.string(), kind: z.enum(["model", "index"]) }), query: z.object({ epoch: z.string().optional() }) }, responses: { 200: { content: { "application/octet-stream": { schema: z.any() } }, description: "The file." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "No such file." } } });

async function transcribe(wav: Uint8Array): Promise<string> {
  const heard = await requestRole("stt", "/v1/audio/transcriptions", { model: "stt", audio_base64: Buffer.from(wav).toString("base64") });
  const text = (heard.body as { text?: unknown } | null)?.text;
  return heard.status === 200 && typeof text === "string" ? text : "";
}

voiceTrainRoutes.openapi(prepare, async (c) => {
  // Awaited inside try, not `.catch()`: the route layer may hand back the form itself, not a promise (see v1.ts).
  let form: FormData | null = null;
  try { form = await c.req.formData(); } catch { form = null; }
  const files = (form?.getAll("file") ?? []).filter((entry): entry is File => entry instanceof File);
  if (!files.length) return fail(c, 422, "no_audio", "Send at least one recording in the form field `file`.");
  if (files.length > MAX_CLIPS || files.some((file) => file.size > MAX_CLIP_BYTES)) return fail(c, 422, "too_large", `Send at most ${MAX_CLIPS} recordings of 60 MB or less.`);
  const wantsIsolation = String(form?.get("isolate") ?? "false") === "true";
  const id = `ds-${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}`;
  const clips = await Promise.all(files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })));
  const deps = realPrepDeps(transcribe);
  if (wantsIsolation && !voiceConversionInstalled()) return fail(c, 503, "not_installed", "Voice isolation comes with the speech conversion engine. Install it, then try again.");
  try {
    const result = await prepareClips({ id, clips, isolate: wantsIsolation }, deps, c.req.raw.signal);
    if (result.pieces === 0) { deleteDataset(id); return fail(c, 422, "no_speech", "No speech could be read in these recordings. Send clearer recordings of one voice."); }
    return c.json(result, 200);
  } catch (error) { deleteDataset(id); return fail(c, 422, "not_prepared", error instanceof Error ? error.message : "The recordings could not be prepared."); }
});
voiceTrainRoutes.openapi(datasetGet, (c) => { const found = readDataset(c.req.param("id")); if (!found) return fail(c, 404, "not_found", "No prepared dataset has that id."); const { dir: _dir, ...rest } = found; return c.json(rest, 200); });
voiceTrainRoutes.openapi(datasetDelete, (c) => c.json({ deleted: deleteDataset(c.req.param("id")) }, 200));
voiceTrainRoutes.openapi(referenceGet, (c) => { const path = datasetReferencePath(c.req.param("id")); if (!path) return fail(c, 404, "not_found", "That dataset has no reference."); return c.body(readFileSync(path), 200, { "Content-Type": "audio/wav" }); });

const statusOf = (job: Job) => {
  const finished = job.state === "done" ? readConverter(job.id) : null;
  return { job: job.id, state: job.state === "stalled" ? "running" : job.state, phase: job.state === "queued" ? "queued" : job.status, stage_label: job.state === "running" ? trainingStage(job.id) : null, progress: Math.round(job.percent), error: job.state === "failed" ? trainingFailure(job.id) ?? job.reason ?? "The converter could not be trained." : null, code: job.state === "failed" ? "failed" : job.state === "cancelled" ? "cancelled" : null, result: finished ? { epochs: finished.epochs, checkpoints: finished.checkpoints, bytes: finished.bytes } : null };
};
voiceTrainRoutes.openapi(train, (c) => {
  const body = c.req.valid("json");
  if (!DATASET_ID.test(body.dataset) || !readDataset(body.dataset)) return fail(c, 404, "not_found", "No prepared dataset has that id. Prepare the recordings first.");
  if (!voiceConversionInstalled() || !hasJobRunner(VOICE_TRAIN_JOB_KIND)) return fail(c, 503, "not_installed", "Voice training comes with the speech conversion engine. Install it, then try again.");
  if (listJobs().some((job) => job.kind === VOICE_TRAIN_JOB_KIND && ["queued", "running", "stalled"].includes(job.state))) return fail(c, 503, "busy", "A voice is already being trained. Wait for it to finish.");
  const submitted = submitJob({ caller: admissionCaller(c), kind: VOICE_TRAIN_JOB_KIND, role: "music", input: { dataset: body.dataset } });
  if ("refused" in submitted) return fail(c, 503, submitted.code ?? "no_memory", submitted.reason);
  return c.json(statusOf(submitted.job), 202);
});
voiceTrainRoutes.openapi(trainList, (c) => c.json({ converters: listConverters().map((entry) => ({ job: entry.job, epochs: entry.epochs, bytes: entry.bytes, created: entry.created })) }, 200));
voiceTrainRoutes.openapi(trainStatus, (c) => { const job = getJob(c.req.param("job")); return job?.kind === VOICE_TRAIN_JOB_KIND ? c.json(statusOf(job), 200) : fail(c, 404, "not_found", "No training job has that id."); });
voiceTrainRoutes.openapi(trainCancel, (c) => {
  const id = c.req.param("job"), job = getJob(id);
  if (job && job.kind === VOICE_TRAIN_JOB_KIND && ["queued", "running", "stalled"].includes(job.state)) { cancelJob(id); return c.json({ job: id, state: "cancelled" }, 200); }
  if (deleteConverter(id)) return c.json({ job: id, state: "deleted" }, 200);
  return fail(c, 404, "not_found", "No training job or converter has that id.");
});
voiceTrainRoutes.openapi(trainFile, (c) => {
  const { job, kind } = c.req.valid("param"); const epoch = c.req.valid("query").epoch;
  const path = converterFile(job, kind, kind === "model" && epoch !== undefined && /^\d+$/.test(epoch) ? Number(epoch) : undefined);
  if (!path) return fail(c, 404, "not_found", "That converter file does not exist.");
  return c.body(readFileSync(path), 200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${kind === "model" ? "model.pth" : "model.index"}"` });
});
export { PHASE_LABELS };
