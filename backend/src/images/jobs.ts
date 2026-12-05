// The job runners behind POST /v1/images/generations and the generative
// operations of POST /v1/images/edits (IMGGEN-STACK-02, IMGGEN-EDIT-01). The
// job record (which Home lists and the event feed carries) holds only the size,
// the seed, the step count and the LoRA ids; the prompt and the pictures wait
// in memory under a token the route made, are taken by the runner once, and are
// never written to a record, a log or the results folder. The generator queue
// (lib/jobs.ts) gives the job its place in line and the governor's admission
// before a runner is called; one generator job runs at a time across pictures
// and video. The kinds are not role ids on purpose: a request for another role
// must never reach this runner.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { registerJobRunner, type Job } from "@/lib/jobs";
import { heavyGate } from "@/lib/heavyGate";
import { recordGeneratedImage } from "@/video/provenance";
import { commitResult, workDir, type ImageResultMeta } from "@/images/results";
import { ImageError, imageGen, overallPercent } from "@/images/imageEngine";
import { IMAGE_FAMILIES, isFamilyId, peakBytes, DEFAULT_FAMILY } from "@/images/models";
import { decideH3Mode } from "@/images/h3Runner";
import { H3_IMAGE_ENGINE, STACK_IMAGE_H3_ID } from "@/lib/modelCatalog";
import { RESTORE_FAMILY, RESTORE_PEAK_BYTES } from "@/images/restore";
import { GenTracker, historyKey, previewExists, previewFile, recordRun } from "@/lib/genProgress";

export const IMAGE_JOB_KIND = "image_generation";
export const IMAGE_EDIT_JOB_KIND = "image_edit_generative";

export interface StashedImage {
  op: "generate" | "edit" | "restore";
  prompt: string;
  negativePrompt: string | null;
  family: string;
  quantize: number | null;
  width: number; height: number; steps: number; seed: number; count: number;
  loras: Array<[string, number]>;
  loraIds: string[];
  initImage: Uint8Array | null;
  strength: number;
  image: Uint8Array | null;
  mask: Uint8Array | null;
  /** IMGEDIT-01: more pictures an edit draws on, after the main one. */
  references?: Uint8Array[];
  region: [number, number, number, number] | null;
  feather: number;
  /** restore: the short side of the finished picture in pixels. */
  resolution?: number;
  /** The starting picture was a photo someone brought, not one this Stack made: the output is not recorded as a free starting picture. */
  derived?: boolean;
  /** GENPREVIEW-01: draw a small preview after each step (default on). */
  preview?: boolean;
  /** Plain sentences for the reply: what the Stack ignored or changed in the request (a `steps` a fixed-step model does not take). */
  notes?: string[];
}
const pending = new Map<string, StashedImage & { at: number }>();
const STASH_TTL_MS = 30 * 60_000;
/** A job cancelled or refused before its runner started never takes its stash, so anything older than half an hour goes. */
export function stashImage(token: string, item: StashedImage): void {
  const now = Date.now();
  for (const [key, value] of pending) if (now - value.at > STASH_TTL_MS) pending.delete(key);
  pending.set(token, { ...item, at: now });
}
export function unstashImage(token: string): StashedImage | null {
  const item = pending.get(token) ?? null;
  pending.delete(token);
  if (!item) return null;
  const { at: _at, ...rest } = item;
  return rest;
}

/** What a job is doing right now, for the status route (the job record carries the percent only). */
const progress = new Map<string, { phase: string; phasePercent: number }>();
const failures = new Map<string, { code: string; message: string; status: number }>();
export function imageProgress(job: string): { phase: string; phasePercent: number } | null { return progress.get(job) ?? null; }
export function imageFailure(job: string): { code: string; message: string; status: number } | null { return failures.get(job) ?? null; }
/** Stages, steps and previews of the jobs in flight, for the status route. */
const trackers = new Map<string, GenTracker>();
export function imageTracker(job: string): GenTracker | null { return trackers.get(job) ?? null; }
/** The latest preview file of a running job, or null (the work folder goes with the job). */
export function imagePreviewPath(job: string): string | null {
  const path = previewFile(workDir(job));
  return trackers.has(job) && previewExists(workDir(job)) ? path : null;
}
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  while (map.size > 200) map.delete(map.keys().next().value as string);
}

/** Width and height from a PNG's header, or null. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export interface ImageJobResult { job: string; model: string; mode: string; ms: number; images: Array<{ index: number; seed: number; width: number; height: number }>; }

function memoryFor(job: Job) {
  const input = (job.input ?? {}) as { family?: string; mode?: string; quantize?: number | null; lora_ids?: string[]; count?: number };
  if (input.mode === "restore") return { requestedBytes: RESTORE_PEAK_BYTES, measuredPeakBytes: RESTORE_PEAK_BYTES, engine: "image-gen" };
  const family = isFamilyId(input.family ?? "") ? input.family as keyof typeof IMAGE_FAMILIES : DEFAULT_FAMILY;
  // MiniMax H3-Image: resident when the governor can hold it now, streaming otherwise; the runner takes the mode chosen here.
  if (family === STACK_IMAGE_H3_ID) { const { peakBytes: held } = decideH3Mode(job.id, input.mode === "edit" ? "edit" : "generate"); return { requestedBytes: held, measuredPeakBytes: held, engine: H3_IMAGE_ENGINE }; }
  const peak = peakBytes(family, input.mode === "edit" ? "edit" : "generate", input.quantize ?? null, input.lora_ids?.length ?? 0);
  return { requestedBytes: peak, measuredPeakBytes: peak, engine: "image-gen" };
}

export function registerImageJobs(): void {
  const runner = async (job: Job, signal: AbortSignal, update: (patch: { status?: string; percent?: number }) => void): Promise<ImageJobResult> => {
    const token = String((job.input as { token?: string } | null)?.token ?? "");
    const item = unstashImage(token);
    if (!item) throw new ImageError("failed", "The request was not received. Send it again.", 400);
    const work = workDir(job.id);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true, mode: 0o700 });
    try {
      const write = (name: string, bytes: Uint8Array | null): string | undefined => {
        if (!bytes) return undefined;
        const path = join(work, "..", `${job.id}.${name}`);
        writeFileSync(path, bytes, { mode: 0o600 });
        return path;
      };
      const staged: string[] = [];
      const keep = (path: string | undefined): string | undefined => { if (path) staged.push(path); return path; };
      const initImage = keep(write("init.bin", item.initImage));
      const image = keep(write("image.bin", item.image));
      const mask = keep(write("mask.bin", item.mask));
      const references = (item.references ?? []).map((bytes, index) => keep(write(`ref${index}.bin`, bytes))!);
      const family = item.family as keyof typeof IMAGE_FAMILIES;
      const single = item.op !== "generate";
      const pacing = heavyGate.pacing(job.id);
      const tracker = new GenTracker("image", historyKey("image", single ? 0 : item.width, single ? 0 : item.height, item.family), pacing.now, (single ? 1 : Math.max(0.25, (item.width * item.height) / (1024 * 1024))) * (item.family === "z-image-turbo" ? 3.2 : 1), pacing.paused);
      tracker.nextUnit(0, item.op === "generate" ? item.count : 1);
      remember(trackers, job.id, tracker);
      const tick = () => { if (tracker.started) update({ percent: Math.round(tracker.snapshot().fraction * 100) }); };
      try {
        const result = await imageGen.run({
          preview: item.op === "generate" && item.preview !== false,
          op: item.op, family, quantize: item.quantize, prompt: item.prompt, steps: item.steps, seed: item.seed, loras: item.loras, outDir: work,
          ...(item.op === "generate" ? { width: item.width, height: item.height, count: item.count } : {}),
          ...(initImage ? { initImage, strength: item.strength } : {}), ...(image ? { image } : {}), ...(mask ? { mask } : {}), ...(references.length > 0 ? { references } : {}), ...(item.region ? { region: item.region } : {}), ...(item.op === "edit" ? { feather: item.feather } : {}), ...(item.op === "restore" ? { resolution: item.resolution } : {}),
        }, {
          jobId: job.id, signal,
          onPhase: (phase, phasePercent) => { remember(progress, job.id, { phase, phasePercent }); update({ status: phase, percent: tracker.started ? Math.round(tracker.snapshot().fraction * 100) : overallPercent(phase, phasePercent) }); },
          onStage: (stage, n, of) => { tracker.enter(stage, n, of); tick(); },
          onPreview: (step, steps) => tracker.setPreview(step, steps),
          onImage: (index) => { if (item.op === "generate") tracker.nextUnit(index + 1, item.count); },
        });
        if (item.op === "generate" && item.count === 1) recordRun(tracker.key, tracker.finish());
        const count = single ? 1 : item.count;
        const images = [] as ImageResultMeta["images"];
        for (let index = 0; index < count; index += 1) {
          const bytes = new Uint8Array(readFileSync(join(work, `${index}.png`)));
          const size = pngSize(bytes) ?? { width: result.width ?? item.width, height: result.height ?? item.height };
          images.push({ index, seed: result.seeds[index] ?? item.seed + index, width: size.width, height: size.height, bytes: bytes.length, thumb_bytes: Bun.file(join(work, `${index}.thumb.jpg`)).size });
          // A picture the Stack made may later start a clip; a photo someone brought may not (VIDEO-GEN-12).
          // A picture that looks like a person is not a free starting picture: using it again needs a fresh proof.
          if (!item.derived) recordGeneratedImage(bytes);
        }
        const meta: ImageResultMeta = {
          job: job.id, created: Math.floor(new Date(job.createdAt).getTime() / 1000), mode: item.op === "restore" ? "restore" : item.op === "edit" ? (item.mask || item.region ? "edit-masked" : "edit") : item.initImage ? "image-to-image" : "generate",
          model: item.op === "restore" ? RESTORE_FAMILY : IMAGE_FAMILIES[family].catalogId, steps: item.steps, quantize: item.quantize, lora_ids: item.loraIds, ...(item.notes?.length ? { notes: item.notes } : {}), ...((job.input as { audience?: unknown } | null)?.audience === "adult" ? { audience: "adult" as const } : {}), ms: result.ms, mlx_peak_gb: result.peakBytes === null ? null : Math.round(result.peakBytes / 1e8) / 10, images,
        };
        update({ status: "ready", percent: 100 });
        commitResult(meta, work);
        remember(progress, job.id, { phase: "ready", phasePercent: 100 });
        return { job: job.id, model: meta.model, mode: meta.mode, ms: meta.ms, images: images.map(({ index, seed, width, height }) => ({ index, seed, width, height })) };
      } finally { for (const path of staged) rmSync(path, { force: true }); }
    } catch (error) {
      if (!signal.aborted && error instanceof ImageError) remember(failures, job.id, { code: error.code, message: error.message, status: error.status });
      else if (!signal.aborted) { const neverFit = error instanceof Error && (error as Error & { code?: string }).code === "never_fits"; remember(failures, job.id, { code: neverFit ? "never_fits" : "failed", message: error instanceof Error ? error.message : String(error), status: neverFit ? 503 : 500 }); }
      throw error;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
  const options = { generator: { role: "image", memory: memoryFor, admissionTimeoutMs: 15_000 } };
  registerJobRunner(IMAGE_JOB_KIND, runner, options);
  registerJobRunner(IMAGE_EDIT_JOB_KIND, runner, options);
}
