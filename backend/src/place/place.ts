// PLACE-01: the Stack's place fingerprint. One JPEG in, one vector out, nothing kept.
//
// A separate worker process in the managed image-tools environment runs DINOv2-base on the picture. The picture goes to it over
// stdin and the answer comes back over stdout, so no picture is ever written to disk. The worker holds a small governor admission
// while it lives, is never paused and is stopped after PLACE_IDLE_MS without a request. Log lines carry counts and milliseconds only.
import { writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { admit, release, type GovernorHandle } from "@/lib/governor";
import { PausableProcess, type PausableWorker } from "@/lib/heavyGate";
import { log } from "@/lib/log";
import { ensureUvEnvironment, managedEnv, uvVenvPython } from "@/lib/uvEnvironment";
import { imageToolModelPath, imageToolsEnvironmentSpec, imageToolsRequirementsFileFor, imageToolsRoot, PLACE_MODEL_ID } from "@/imagetools/imageTools";
import workerScript from "./place_worker.py" with { type: "file" };
import coreScript from "./place_core.py" with { type: "file" };

export const PLACE_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const PLACE_RATE_PER_MINUTE = 60;
/** What the worker may use while it lives: the base model plus onnxruntime and the decoded picture. */
export const PLACE_ESTIMATED_BYTES = 1_200_000_000;
const idleMs = (): number => Number(process.env.PLACE_IDLE_MS ?? 120_000);
const MODEL_MISSING = "The place fingerprint model is not installed yet. Install the Look part from Home's Engines page, then try again.";

export type PlaceErrorCode = "too_large" | "not_jpeg" | "too_fast" | "bad_box" | "model_missing" | "no_memory" | "unsupported" | "setup_failed" | "failed";
/** A refusal with a stable code and the status the route returns; the message says what happened and what to do. */
export class PlaceError extends Error {
  constructor(readonly code: PlaceErrorCode, message: string, readonly status: number) { super(message); }
}

export interface PlaceOptions { box?: number[]; masks?: number[][] }

export interface PlaceResult {
  vector_b64: string;
  dims: number;
  model: string;
  cost: { ms: number };
}

export interface PlaceWorkerReply { ok: boolean; code?: string; vector_b64?: string; dims?: number; ms?: number }
export interface PlaceWorker { request(modelPath: string, jpeg: Uint8Array, options?: PlaceOptions): Promise<PlaceWorkerReply>; kill(): void; exited: Promise<number>; pausable?: PausableWorker }

export interface PlaceDeps {
  supported: () => boolean;
  ensureEnvironment: () => Promise<void>;
  modelPath: () => string | null;
  /** Holds the memory the worker may use; a string is a refusal. */
  hold: (signal?: AbortSignal) => Promise<{ release(): void } | string>;
  spawn: () => Promise<PlaceWorker>;
  now: () => number;
  log: (message: string, ...values: unknown[]) => void;
}

const jpegLooksComplete = (jpeg: Uint8Array): boolean => jpeg.length >= 4 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[jpeg.length - 2] === 0xff && jpeg[jpeg.length - 1] === 0xd9;

const looksLikeBox = (box: number[]): boolean => box.length === 4 && box.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) && box[2]! > box[0]! && box[3]! > box[1]!;

export class PlaceService {
  private worker: PlaceWorker | null = null;
  private holder: { release(): void } | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private building = false;
  private busy = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly requestTimes = new Map<string, number[]>();

  constructor(private readonly deps: PlaceDeps = defaultPlaceDeps) {}

  status(): { state: "unsupported" | "needs-setup" | "building" | "idle" | "running"; model: boolean; reason: string | null } {
    const supported = this.deps.supported();
    const state = !supported ? "unsupported" : this.building ? "building" : this.busy > 0 ? "running" : this.worker ? "idle" : "needs-setup";
    return { state, model: this.deps.modelPath() !== null, reason: supported ? null : `Place is not available on ${process.platform} ${process.arch} yet.` };
  }

  /** Fingerprints one picture. `source` keys the short memory of what that camera has seen; nothing else is kept. */
  fingerprint(source: string, jpeg: Uint8Array, options: PlaceOptions = {}, signal?: AbortSignal): Promise<PlaceResult> {
    if (jpeg.byteLength > PLACE_MAX_IMAGE_BYTES) throw new PlaceError("too_large", "The picture must be 4 MB or smaller. Send a smaller JPEG.", 413);
    if (!jpegLooksComplete(jpeg)) throw new PlaceError("not_jpeg", "Send one complete JPEG picture.", 415);
    this.checkBoxes(options);
    this.checkRate(source);
    const next = this.chain.then(() => this.execute(source, jpeg, options, signal), () => this.execute(source, jpeg, options, signal));
    this.chain = next.catch(() => {});
    return next;
  }

  /** Stops the worker now (shutdown, or a test). */
  stop(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const worker = this.worker;
    this.worker = null;
    worker?.kill();
    this.holder?.release();
    this.holder = null;
  }

  /** Stops the worker only when it is loaded and not working (the memory watchdog's way to give memory back); true when it stopped one. */
  stopIfIdle(): boolean {
    if (!this.worker || this.busy > 0) return false;
    this.stop();
    return true;
  }

  private checkBoxes(options: PlaceOptions): void {
    const { box, masks } = options;
    if (box !== undefined && !looksLikeBox(box)) {
      throw new PlaceError("bad_box", "A box must be [left, top, right, bottom] as fractions of the picture, with right greater than left and bottom greater than top. Send boxes like [0.1, 0.2, 0.5, 0.6].", 422);
    }
    if (masks !== undefined) {
      if (masks.length > 16) throw new PlaceError("bad_box", "Send at most 16 masks, each as [left, top, right, bottom] fractions of the picture.", 422);
      if (!masks.every(looksLikeBox)) throw new PlaceError("bad_box", "Each mask must be [left, top, right, bottom] as fractions of the picture, with right greater than left and bottom greater than top. Send masks like [[0.1, 0.2, 0.5, 0.6]].", 422);
    }
  }

  private checkRate(source: string): void {
    const now = this.deps.now();
    const recent = (this.requestTimes.get(source) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= PLACE_RATE_PER_MINUTE) throw new PlaceError("too_fast", `Place takes at most ${PLACE_RATE_PER_MINUTE} pictures a minute from one source. Wait a moment and try again.`, 429);
    recent.push(now);
    this.requestTimes.set(source, recent);
    for (const [id, times] of this.requestTimes) if (times.every((at) => now - at >= 60_000)) this.requestTimes.delete(id);
  }

  private async ensureWorker(signal?: AbortSignal): Promise<PlaceWorker> {
    if (this.worker) return this.worker;
    if (!this.deps.supported()) throw new PlaceError("unsupported", `Place is not available on ${process.platform} ${process.arch} yet.`, 503);
    this.building = true;
    try { await this.deps.ensureEnvironment(); }
    catch (error) { throw new PlaceError("setup_failed", `Place could not be set up: ${error instanceof Error ? error.message : String(error)}. Check this computer's internet connection and try again.`, 503); }
    finally { this.building = false; }
    const held = await this.deps.hold(signal);
    if (typeof held === "string") throw new PlaceError("no_memory", `There is not enough free memory for Place right now (${held}). Close something heavy or wait, then try again.`, 503);
    try {
      const worker = await this.deps.spawn();
      this.worker = worker;
      this.holder = held;
      void worker.exited.then(() => { if (this.worker === worker) this.stop(); });
      return worker;
    } catch (error) {
      held.release();
      throw new PlaceError("failed", `Place could not start: ${error instanceof Error ? error.message : String(error)}.`, 500);
    }
  }

  private async execute(source: string, jpeg: Uint8Array, options: PlaceOptions, signal?: AbortSignal): Promise<PlaceResult> {
    if (signal?.aborted) throw new PlaceError("failed", "Cancelled.", 499);
    this.busy += 1;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    try {
      const model = this.deps.modelPath();
      if (!model) throw new PlaceError("model_missing", MODEL_MISSING, 503);
      const worker = await this.ensureWorker(signal);
      const reply = await worker.request(model, jpeg, options);
      if (!reply.ok || !reply.vector_b64 || !reply.dims) {
        if (reply.code === "bad_box") throw new PlaceError("bad_box", "A box must be [left, top, right, bottom] as fractions of the picture, with right greater than left and bottom greater than top. Send boxes like [0.1, 0.2, 0.5, 0.6].", 422);
        if (reply.code === "not_jpeg") throw new PlaceError("not_jpeg", "That is not a picture Place can read. Send a complete JPEG.", 415);
        throw new PlaceError("failed", "Place could not read this picture. Try another one.", 500);
      }
      const ms = reply.ms ?? 0;
      this.deps.log("place: %d masks in %d ms", options.masks?.length ?? 0, Math.round(ms));
      return { vector_b64: reply.vector_b64, dims: reply.dims, model: PLACE_MODEL_ID, cost: { ms } };
    } finally {
      this.busy -= 1;
      if (this.worker && this.busy === 0) this.idleTimer = setTimeout(() => { this.deps.log("place worker stopped after being idle"); this.stop(); }, idleMs());
    }
  }
}

/** Takes the memory the worker may use from the governor; a string is the reason it was refused. */
async function holdMemory(signal?: AbortSignal): Promise<{ release(): void } | string> {
  const answer = await admit({ id: "place", kind: "jit", requestedBytes: PLACE_ESTIMATED_BYTES, pinned: true });
  if ("refused" in answer) return answer.reason;
  let handle: GovernorHandle;
  if ("queued" in answer) {
    const settled = await Promise.race([answer.admitted, new Promise<{ refused: true; reason: string }>((resolve) => { signal?.addEventListener("abort", () => resolve({ refused: true, reason: "Cancelled." }), { once: true }); })]);
    if ("refused" in settled) return settled.reason;
    handle = settled;
  } else handle = answer;
  return { release: () => release(handle) };
}

/** Wraps a spawned worker in the length-prefixed binary protocol, one request at a time. */
export function placeWorkerHandle(child: { pid?: number; stdin: { write(data: Uint8Array): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }): PlaceWorker {
  const waiting: ((reply: PlaceWorkerReply) => void)[] = [];
  void (async () => { for await (const _ of child.stderr as unknown as AsyncIterable<Uint8Array>) { /* the worker says nothing worth keeping */ } })().catch(() => {});
  void (async () => {
    let buffer = new Uint8Array(0);
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      const joined = new Uint8Array(buffer.length + chunk.length);
      joined.set(buffer);
      joined.set(chunk, buffer.length);
      buffer = joined;
      while (buffer.length >= 4) {
        const length = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0);
        if (buffer.length < 4 + length) break;
        const text = new TextDecoder().decode(buffer.slice(4, 4 + length));
        buffer = buffer.slice(4 + length);
        try { waiting.shift()?.(JSON.parse(text) as PlaceWorkerReply); } catch { waiting.shift()?.({ ok: false, code: "failed" }); }
      }
    }
  })().catch(() => {});
  const exited = child.exited.then((code) => { for (const resolve of waiting.splice(0)) resolve({ ok: false, code: "failed" }); return code; });
  const pausable = new PausableProcess(child.pid ?? null, child.exited);
  return {
    exited,
    pausable,
    kill: () => pausable.killAfterResume(() => { try { child.kill(); } catch { /* already gone */ } }),
    request: (modelPath, jpeg, options) => new Promise<PlaceWorkerReply>((resolve) => {
      waiting.push(resolve);
      const header = new TextEncoder().encode(JSON.stringify({ model: modelPath, box: options?.box ?? null, masks: options?.masks ?? [] }));
      const frame = new Uint8Array(8 + header.length + jpeg.length);
      const view = new DataView(frame.buffer);
      view.setUint32(0, header.length);
      view.setUint32(4, jpeg.length);
      frame.set(header, 8);
      frame.set(jpeg, 8 + header.length);
      child.stdin.write(frame);
      child.stdin.flush?.();
    }),
  };
}

export const defaultPlaceDeps: PlaceDeps = {
  supported: () => imageToolsRequirementsFileFor() !== null,
  ensureEnvironment: () => ensureUvEnvironment(imageToolsEnvironmentSpec(), () => {}),
  modelPath: () => imageToolModelPath(PLACE_MODEL_ID),
  hold: holdMemory,
  spawn: async () => {
    const root = imageToolsRoot();
    // The worker's code (not any picture) goes next to the image tools' own worker, as that one does.
    writeFileSync(join(root, "place_worker.py"), await Bun.file(workerScript).text());
    writeFileSync(join(root, "place_core.py"), await Bun.file(coreScript).text());
    const env = managedEnv({ PYTHONUNBUFFERED: "1", HF_HUB_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1" });
    delete env.HF_TOKEN; delete env.HUGGING_FACE_HUB_TOKEN;
    const child = Bun.spawn([process.env.IMAGE_TOOLS_PYTHON ?? uvVenvPython(root), "-I", join(root, "place_worker.py")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    return placeWorkerHandle(child);
  },
  now: () => Date.now(),
  log,
};

export const placeService = new PlaceService();
