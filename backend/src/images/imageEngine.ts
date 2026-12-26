// IMGGEN-STACK-01: the Stack's picture generation service. FLUX.2 Klein 4B
// (the default) and Z-Image-Turbo, run by mflux (MIT, pinned in a hashed
// requirements file) on the Apple GPU inside one managed Python 3.12
// environment (the same uv builder as the voice engines, the image tools and
// the video engine). One worker starts on the first request and exits after
// the configured idle window. It keeps the create model warm and can load the
// edit model beside it when the governor reports room. The weights are pinned
// model records in the hub cache, so the worker needs no network at run time
// and runs with HF_HUB_OFFLINE=1.
//
// The job queue takes its per-request governor admission before this service is
// called. When an edit grows the warm pool, this service checks the remaining
// budget for the planned 29 GB pair and tells the worker to keep both models
// or swap one at a time. The governor lets one generator job run at a time
// across pictures and video.
//
// Safety posture: the model has no filter and the Stack makes no decision about
// who is in a picture or who is asking. The Stack enforces what it can know:
// the hard size limits, the tier, the LoRA audience lock, and which LoRAs may
// ever be added (never a minor in a sexual context). Age and surface gates, the prompt floor and the finished-picture
// check live in Home, where the person is known.
import { engineIdleMs } from "@/lib/engineIdle";
import { heavyGate, PausableProcess, type Lease, type PausableWorker } from "@/lib/heavyGate";
import { TreeSnapshot } from "@/lib/processTree";
import { registerOwned } from "@/lib/ownedProcesses";
import { lowMemoryRefusal } from "@/lib/memoryState";
import { lowDiskRefusal } from "@/lib/diskState";
import { diskAdmission } from "@/lib/diskState";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "@/lib/fs";
import { basename, join } from "node:path";
import { MANAGED_RUNTIMES } from "@/lib/engineCatalog";
import { forgetLoadedItem, getGovernorStatus, GovernorRules, refreshMeasuredPeakById, setIdleTtlSeconds, setWarmWorkerUnload } from "@/lib/governor";
import { log, logger } from "@/lib/log";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, managedEnv, uvEnvironmentReady, uvVenvPath, uvVenvPython, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import { READY_TTL_MS, type RoleStateRecord } from "@/roles";
import { DEFAULT_FAMILY, familyInstalled, familySnapshot, IMAGE_FAMILIES, IMAGE_MAX_SIDE, IMAGE_MIN_SIDE, IMAGE_SIZE_STEP, imageAvailability, installedFamilies, peakBytes, type ImageFamily, type ImageFamilyId } from "@/images/models";
import { ImageError } from "@/images/errors";
import { defaultH3Deps, h3EditPrompt, h3ModeFor, runH3, takeH3Mode, type H3Deps } from "@/images/h3Runner";
import { STACK_IMAGE_H3_ID } from "@/lib/modelCatalog";
import { imageDimensions } from "@/media/maskStill";
import { readFileSync } from "@/lib/fs";
import { RESTORE_FAMILY, RESTORE_LABEL, RESTORE_PEAK_BYTES, restoreSnapshot, type RestoreFamilyId } from "@/images/restore";
import darwinArm64Requirements from "./image-gen.darwin-arm64.requirements.txt" with { type: "file" };
import workerScript from "./mflux_worker.py" with { type: "file" };
// The Stack is a compiled binary: only files imported as assets are embedded, under content-hash names, so every Python module the worker imports
// must be imported here explicitly and deployed under the plain name its `import` needs (a directory listing of the embedded folder is not reliable).
import maskBlendScript from "./mask_blend.py" with { type: "file" };

export const IMAGE_GEN_NAME = "image-gen";
export const IMAGE_GEN_VERSION = MANAGED_RUNTIMES.find((runtime) => runtime.name === IMAGE_GEN_NAME)?.version ?? "0.23.0";
const idleMs = (): number => engineIdleMs("image");
const deadlineMs = (family: ImageFamilyId | RestoreFamilyId, count: number, cold = false): number => Number(process.env.IMAGE_DEADLINE_MS ?? (((IMAGE_FAMILIES[family as ImageFamilyId] as ImageFamily | undefined)?.deadlineMinutes ?? 2) + (cold ? (IMAGE_FAMILIES[family as ImageFamilyId] as ImageFamily | undefined)?.coldStartMinutes ?? 0 : 0)) * 60_000 * Math.max(1, count));

export { ImageError };
const STATUS_BY_CODE: Record<string, number> = { bad_request: 422, unsupported_edit: 422, mask_empty: 422, model_missing: 503, out_of_memory: 507, timeout: 504, cancelled: 499, worker_stopped: 500, failed: 500 };
const MESSAGE_BY_CODE: Record<string, string> = {
  mask_empty: "The mask is empty. Paint the part of the picture to change, then try again.",
  unsupported_edit: "This picture model cannot edit a picture. Edits use FLUX.2 Klein 4B.",
};

export function imageRequirementsFileFor(platform = process.platform, arch = process.arch): string | null {
  if (platform === "darwin" && arch === "arm64") return darwinArm64Requirements;
  return null;
}
export function imageGenRoot(): string { return engineTagRoot(IMAGE_GEN_NAME, IMAGE_GEN_VERSION); }
export function imageGenProof(): string { return join(uvVenvPath(imageGenRoot()), "lib", "python3.12", "site-packages", "mflux", "__init__.py"); }
export function imageGenEnvironmentReady(): boolean { return uvEnvironmentReady({ name: IMAGE_GEN_NAME, version: IMAGE_GEN_VERSION, root: imageGenRoot(), proof: imageGenProof() }); }
function spec(): UvEnvironmentSpec { return { name: IMAGE_GEN_NAME, version: IMAGE_GEN_VERSION, root: imageGenRoot(), requirements: imageRequirementsFileFor(), proof: imageGenProof() }; }

/** The environment (first time only; a second caller joins the build). */
export function ensureImageGenEnvironment(onProgress: (phase: string) => void = () => {}, options: { signal?: AbortSignal } = {}): Promise<void> {
  if (!imageRequirementsFileFor()) throw new Error(`The picture generator is not available on ${process.platform} ${process.arch} yet.`);
  return ensureUvEnvironment(spec(), onProgress, options);
}

/** The worker script (its embedded name may carry a hash) and each local module it imports, which must keep its plain name. */
export const IMAGE_WORKER_FILES: ReadonlyArray<{ name: string; source: string }> = [
  { name: basename(workerScript), source: workerScript },
  { name: "mask_blend.py", source: maskBlendScript },
];

/** Copy the worker and the Python modules it imports into its isolated engine directory (plain names for the modules). */
export function deployImageWorkerModules(root: string, files: ReadonlyArray<{ name: string; source: string }> = IMAGE_WORKER_FILES): string[] {
  mkdirSync(root, { recursive: true });
  for (const file of files) writeFileSync(join(root, file.name), readFileSync(file.source, "utf8"));
  return files.map((file) => file.name);
}

// ---- the worker protocol ----

export interface WorkerRequest {
  id: string; op: "generate" | "edit" | "restore"; family: ImageFamilyId | RestoreFamilyId; quantize: number | null; model_dir: string; loras: Array<[string, number]>;
  create_family?: ImageFamilyId; edit_family?: ImageFamilyId; pool_strategy?: "pool" | "single";
  prompt: string; width?: number; height?: number; steps: number; seed: number; count?: number; out_dir: string;
  init_image?: string; strength?: number; image?: string; mask?: string; references?: string[]; region?: [number, number, number, number]; feather?: number;
  /** restore: the short side of the finished picture in pixels (the worker keeps the picture's proportions), and mflux's low-RAM mode. */
  resolution?: number; low_ram?: boolean;
  /** GENPREVIEW-01: write a small preview picture (`<out_dir>/preview.jpg`) after each denoising step. */
  preview?: boolean;
}
export type WorkerEvent =
  | { id: string | null; event: "phase"; phase: "loading" | "rendering" | "decoding"; percent?: number }
  | { id: string | null; event: "stage"; stage: string; n?: number; of?: number }
  | { id: string | null; event: "preview"; index: number; step: number; steps: number }
  | { id: string | null; event: "image"; index: number; seed: number };
export interface WorkerReply { id: string | null; ok: boolean; code?: string; error?: string; diag?: { type?: string; frames?: string[]; message?: string | null }; seeds?: number[]; ms?: number; peak_bytes?: number; width?: number; height?: number; }
export interface WorkerHandle {
  send(request: WorkerRequest, options: { onEvent: (event: WorkerEvent) => void; deadlineMs: number }): Promise<WorkerReply>;
  cancel(id: string): void;
  kill(graceMs?: number): void;
  exited: Promise<number>;
  /** ISOLATION-01: the process, for the gate that stops it while chat is working (absent on a scripted worker). */
  pausable?: PausableWorker;
}

export interface ImageGenDeps {
  supported: () => boolean;
  ensureEnvironment: (onProgress: (phase: string) => void, signal?: AbortSignal) => Promise<void>;
  spawn: () => Promise<WorkerHandle>;
  /** The snapshot folder of an installed family, or null. */
  snapshot: (family: ImageFamilyId | RestoreFamilyId) => string | null;
  /** Test seam for the governor's incremental pool-growth verdict. */
  poolGrowthFits?: (activeRequestPeakBytes: number) => boolean;
  /** MiniMax H3-Image runs one process per picture (images/h3Runner.ts); the suite swaps in a fake here. */
  h3?: H3Deps;
  /** Test seam for deadline assertions without wall-clock sleeps. */
  deadlineTimer?: (ms: number, expire: () => void) => { clear: () => void };
}

export const defaultImageGenDeps: ImageGenDeps = {
  supported: () => !!imageRequirementsFileFor(),
  ensureEnvironment: (onProgress, signal) => ensureImageGenEnvironment(onProgress, { signal }),
  snapshot: (family) => family === RESTORE_FAMILY ? restoreSnapshot() : familySnapshot(family),
  spawn: async () => {
    const root = imageGenRoot();
    deployImageWorkerModules(root);
    const script = join(root, basename(workerScript));
    const cwd = join(root, "run");
    mkdirSync(cwd, { recursive: true });
    const env = managedEnv({ PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1", TQDM_DISABLE: "1", TOKENIZERS_PARALLELISM: "false", MFLUX_CACHE_DIR: join(root, "cache") });
    delete env.HF_TOKEN; delete env.HUGGING_FACE_HUB_TOKEN;
    const child = Bun.spawn([process.env.IMAGE_GEN_PYTHON ?? uvVenvPython(root), "-s", script], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    return workerHandle(child);
  },
};

/** Wraps a spawned worker in the line protocol: one request at a time, events while it runs, one reply at the end, a cancel line at any moment. */
export function workerHandle(child: { pid?: number; stdin: { write(data: string): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }, timerFactory?: ImageGenDeps["deadlineTimer"]): WorkerHandle {
  let ready: () => void = () => {};
  let isReady = false;
  const started = new Promise<void>((resolve) => { ready = () => { isReady = true; resolve(); }; });
  const slot: { current: { id: string; onEvent: (event: WorkerEvent) => void; resolve: (reply: WorkerReply) => void } | null } = { current: null };
  // Keep only a few sanitized startup lines; runtime stderr may contain user prompts.
  const startupStderr: string[] = [];
  const stderrDone = (async () => { const decoder = new TextDecoder(); let pending = ""; for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) { pending += decoder.decode(chunk, { stream: true }); let newline: number; while ((newline = pending.indexOf("\n")) >= 0) { if (startupStderr.length < 6) startupStderr.push(pending.slice(0, newline).replace(/(?:\/Users\/|\/home\/|\/private\/var\/)[^\s:]*/g, "<path>").slice(0, 400)); pending = pending.slice(newline + 1); } } if (pending && startupStderr.length < 6) startupStderr.push(pending.replace(/(?:\/Users\/|\/home\/|\/private\/var\/)[^\s:]*/g, "<path>").slice(0, 400)); })().catch(() => {});
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
        if (!line.startsWith("{")) continue;
        try {
          const message = JSON.parse(line) as (WorkerReply & { ready?: boolean; event?: string }) | WorkerEvent;
          if ("ready" in message && message.ready) ready();
          else if ("event" in message && message.event) { if (slot.current && message.id === slot.current.id) slot.current.onEvent(message as WorkerEvent); }
          else if (slot.current && message.id === slot.current.id) slot.current.resolve(message as WorkerReply);
        } catch { /* not a message */ }
      }
    }
  })().catch(() => {});
  const exited = child.exited.then(async (code) => {
    await stderrDone;
    if (!isReady) logger.appendLine(JSON.stringify({ event: "image.worker_start_failed", stderr: startupStderr.slice(0, 6) }));
    if (slot.current) slot.current.resolve({ id: slot.current.id, ok: false, code: "worker_stopped", error: isReady ? "The picture engine stopped before the picture was finished. Try again." : "The picture engine could not start. Try again in a few minutes; if it keeps failing the Stack's log has the reason." });
    return code;
  });
  const pausable = new PausableProcess(child.pid ?? null, child.exited);
  const tree = new TreeSnapshot(child.pid ?? -1);
  tree.refresh();
  const owned = registerOwned("image-worker", tree);
  const stopTree = (graceMs: number) => pausable.killAfterResume(() => { const members = tree.refresh().length; void tree.stopAll(graceMs).then(() => { owned.finished(); const survivors = tree.survivors().length; if (members > 1) log(JSON.stringify({ event: "worker.tree_stopped", role: "image", members, survivors })); }); });
  return {
    exited,
    pausable,
    kill: (graceMs = 2_000) => stopTree(graceMs),
    // A cancel line is read only by a running worker.
    cancel: (id) => { pausable.resume(); try { child.stdin.write(`${JSON.stringify({ op: "cancel", id })}\n`); child.stdin.flush?.(); } catch { /* gone */ } },
    send: async (request, options) => {
      await Promise.race([started, exited.then(() => {})]);
      if (!isReady) return { id: request.id, ok: false, code: "worker_stopped", error: "The picture engine could not start. Try again in a few minutes; if it keeps failing the Stack's log has the reason." };
      return await new Promise<WorkerReply>((resolve) => {
        tree.refresh(); owned.refresh();
        const expire = () => { stopTree(2_000); resolve({ id: request.id, ok: false, code: "timeout", error: "The picture took too long and was stopped. Try a smaller size or fewer pictures." }); };
        const timer = timerFactory ? timerFactory(options.deadlineMs, expire) : pausable.deadline(options.deadlineMs, expire);
        slot.current = { id: request.id, onEvent: options.onEvent, resolve: (reply) => { timer.clear(); slot.current = null; resolve(reply); } };
        child.stdin.write(`${JSON.stringify(request)}\n`); child.stdin.flush?.();
      });
    },
  };
}

// ---- the service ----

export type ImageState = "unsupported" | "off" | "not-installed" | "needs-setup" | "building" | "idle" | "running";

export interface ImageRunInput {
  op: "generate" | "edit" | "restore"; family: ImageFamilyId | RestoreFamilyId; quantize: number | null; prompt: string; width?: number; height?: number; steps: number; seed: number; count?: number;
  /** restore: the short side of the finished picture in pixels. */
  resolution?: number;
  loras: Array<[string, number]>; outDir: string;
  initImage?: string; strength?: number; image?: string; mask?: string; references?: string[]; region?: [number, number, number, number]; feather?: number;
  /** Ask the worker for per-step previews (generate only). */
  preview?: boolean;
}
export interface ImageRunResult { seeds: number[]; ms: number; peakBytes: number | null; width: number | null; height: number | null; }

/** Overall progress from the phases: load 5 percent, the steps and decode 95 (the worker reports the picture-weighted percent itself). */
export function overallPercent(phase: string, phasePercent: number): number {
  const p = Math.max(0, Math.min(100, phasePercent)) / 100;
  if (phase === "loading" || phase === "setting up") return Math.round(5 * p);
  return Math.round(5 + 94 * p);
}

export interface ImageRunOptions {
  signal?: AbortSignal; jobId: string;
  onPhase?: (phase: string, phasePercent: number) => void;
  onStage?: (stage: string, n: number | null, of: number | null) => void;
  onPreview?: (step: number, steps: number) => void;
  onImage?: (index: number) => void;
}

export class ImageGenService {
  private worker: WorkerHandle | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private building: string | null = null;
  private busy = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private lastSuccessAt: number | null = null;
  private lastPhase: string | null = null;
  private coldStartPending = false;
  private deps: ImageGenDeps;
  constructor(deps: ImageGenDeps = defaultImageGenDeps) { this.deps = deps; }

  /** The suite swaps in a scripted worker; null puts the real one back. */
  useDeps(deps: ImageGenDeps | null): void { this.stopWorker(); this.deps = deps ?? defaultImageGenDeps; }
  supported(): boolean { return this.deps.supported(); }
  /** The picture families whose weights are installed and verified. */
  families(): ImageFamilyId[] { return installedFamilies(); }
  hasModels(): boolean { return this.families().length > 0; }
  get workerAlive(): boolean { return this.worker !== null; }
  get phase(): string | null { return this.lastPhase; }
  get lastSuccess(): number | null { return this.lastSuccessAt; }

  status(): { state: ImageState; phase: string | null; building: string | null; models: boolean; environment: boolean } {
    const availability = imageAvailability(this.deps.supported());
    const models = this.hasModels();
    const state: ImageState = !this.deps.supported() ? "unsupported" : !availability.available ? "off" : !models ? "not-installed" : this.building ? "building" : this.busy > 0 ? "running" : this.worker ? "idle" : "needs-setup";
    return { state, phase: this.busy > 0 ? this.lastPhase : null, building: this.building, models, environment: imageGenEnvironmentReady() };
  }

  /** Runs one request, one at a time. The caller (the job runner) holds the governor admission. Throws an ImageError that says what to do. */
  run(input: ImageRunInput, options: ImageRunOptions): Promise<ImageRunResult> {
    setIdleTtlSeconds("image-pool", Math.ceil(idleMs() / 1000));
    const next = this.chain.then(() => this.execute(input, options), () => this.execute(input, options));
    this.chain = next.catch(() => {});
    return next;
  }

  private async ensureWorker(onPhase: (phase: string, percent: number) => void, signal?: AbortSignal): Promise<WorkerHandle> {
    if (this.worker) return this.worker;
    onPhase("setting up", 0);
    try {
      await this.deps.ensureEnvironment((phase) => { this.building = phase; onPhase("setting up", 0); }, signal);
    } catch (error) {
      if (signal?.aborted) throw new ImageError("cancelled", "Cancelled.", 499);
      throw new ImageError("setup_failed", `The picture engine could not be set up: ${error instanceof Error ? error.message : String(error)}. Check this computer's internet connection and try again.`, 503);
    } finally { this.building = null; }
    try {
      const worker = await this.deps.spawn();
      this.worker = worker;
      this.coldStartPending = true;
      void worker.exited.then(() => { if (this.worker === worker) this.stopWorker(); });
      return worker;
    } catch (error) {
      throw new ImageError("failed", `The picture engine could not start: ${error instanceof Error ? error.message : String(error)}.`, 500);
    }
  }

  private stopWorker(graceMs = 5_000): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const worker = this.worker; this.worker = null;
    if (worker) void worker.exited.finally(() => forgetLoadedItem("image-pool"));
    else forgetLoadedItem("image-pool");
    worker?.kill(graceMs);
  }

  /** Stops the worker now (shutdown, a repair, or a test). */
  stop(): void { this.stopWorker(); }

  /** Stops the worker only when it is loaded and not working (the memory watchdog's way to give memory back); true when it stopped one. */
  stopIfIdle(): boolean {
    // No worker alive: nothing holds the memory, so the ledger entry goes at once.
    if (!this.worker) { forgetLoadedItem("image-pool"); return false; }
    if (!this.worker || this.busy > 0) return false;
    this.stopWorker();
    return true;
  }

  /** MiniMax H3-Image: no warm worker. One process per picture, started and stopped inside this call; the mode is the one the governor's grant was sized for. */
  private async executeH3(input: ImageRunInput, options: ImageRunOptions, modelsDir: string, onPhase: (phase: string, percent: number) => void): Promise<ImageRunResult> {
    const op = input.op === "edit" ? "edit" : "generate";
    const mode = takeH3Mode(options.jobId) ?? h3ModeFor(getGovernorStatus(), op);
    const pictures = op === "edit" ? [input.image, ...(input.references ?? [])].filter((path): path is string => !!path) : [];
    const size = op === "edit" ? editSize(input.image) : { width: input.width ?? 1024, height: input.height ?? 1024 };
    this.busy += 1;
    try {
      const result = await runH3({ op, prompt: op === "edit" ? h3EditPrompt(input.prompt, pictures.length) : input.prompt, ...size, seed: input.seed, count: op === "edit" ? 1 : input.count ?? 1, pictures, outDir: input.outDir, modelsDir, mode }, { signal: options.signal, jobId: options.jobId, onPhase, onImage: options.onImage }, this.deps.h3 ?? defaultH3Deps);
      this.lastSuccessAt = Date.now();
      return { seeds: result.seeds, ms: result.ms, peakBytes: result.peakBytes, width: null, height: null };
    } finally {
      this.busy -= 1;
    }
  }

  private async execute(input: ImageRunInput, options: ImageRunOptions): Promise<ImageRunResult> {
    const onPhase = (phase: string, percent: number) => { this.lastPhase = phase; options.onPhase?.(phase, percent); };
    if (options.signal?.aborted) throw new ImageError("cancelled", "Cancelled.", 499);
    const modelDir = this.deps.snapshot(input.family);
    if (!modelDir) throw new ImageError("model_missing", input.family === RESTORE_FAMILY ? `${RESTORE_LABEL} is not installed yet. An admin can add it in Settings, AI & models.` : `${IMAGE_FAMILIES[input.family as ImageFamilyId].label} is not installed yet. Install it from Home's Engines page, then try again.`, 503);
    if (input.family === STACK_IMAGE_H3_ID) return this.executeH3(input, options, modelDir, onPhase);
    this.busy += 1;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let lease: Lease | undefined;
    try {
      const worker = await this.ensureWorker(onPhase, options.signal);
      lease = heavyGate.attach({ role: "image", jobId: options.jobId, worker: worker.pausable });
      mkdirSync(input.outDir, { recursive: true, mode: 0o700 });
      const request: WorkerRequest = {
        id: options.jobId, op: input.op, family: input.family, quantize: input.quantize, model_dir: modelDir, loras: input.loras, prompt: input.prompt, steps: input.steps, seed: input.seed, out_dir: input.outDir,
        create_family: input.family as ImageFamilyId, edit_family: ((IMAGE_FAMILIES[input.family as ImageFamilyId] as ImageFamily | undefined)?.editFamily ?? DEFAULT_FAMILY) as ImageFamilyId, pool_strategy: (this.deps.poolGrowthFits?.(input.op === "restore" ? RESTORE_PEAK_BYTES : peakBytes(input.family as ImageFamilyId, input.op, input.quantize, input.loras.length)) ?? getGovernorStatus().loaded.some((item) => item.id === "image-pool" && item.peakBytes >= IMAGE_POOL_PEAK_BYTES)) ? "pool" : "single",
        ...(input.width !== undefined ? { width: input.width, height: input.height } : {}), ...(input.count !== undefined ? { count: input.count } : {}),
        ...(input.preview && input.op === "generate" ? { preview: true } : {}), ...(input.initImage ? { init_image: input.initImage, strength: input.strength } : {}), ...(input.image ? { image: input.image } : {}), ...(input.mask ? { mask: input.mask } : {}), ...(input.references && input.references.length > 0 ? { references: input.references } : {}), ...(input.region ? { region: input.region } : {}), ...(input.feather !== undefined ? { feather: input.feather } : {}),
        ...(input.op === "restore" ? { resolution: input.resolution, low_ram: true } : {}),
      };
      const aborted = new Promise<never>((_, reject) => {
        const stop = () => {
          // Between steps the worker stops by itself; a worker that does not answer in ten seconds is killed and the next job starts a fresh one.
          worker.cancel(options.jobId);
          killTimer = setTimeout(() => { this.stopWorker(); }, 10_000);
          reject(new ImageError("cancelled", "Cancelled.", 499));
        };
        if (options.signal?.aborted) stop(); else options.signal?.addEventListener("abort", stop, { once: true });
      });
      aborted.catch(() => {});
      const firstRequest = this.coldStartPending;
      const requestDeadline = deadlineMs(input.family, input.count ?? 1, firstRequest);
      onPhase(firstRequest ? "Waking the picture engine" : "loading", 0);
      const sent = worker.send(request, { deadlineMs: requestDeadline, onEvent: (event) => {
        if (event.event === "phase") { this.coldStartPending = false; onPhase(event.phase, event.percent ?? 0); }
        else if (event.event === "stage") options.onStage?.(event.stage, event.n ?? null, event.of ?? null);
        else if (event.event === "preview") options.onPreview?.(event.step, event.steps);
        else options.onImage?.(event.index);
      } });
      // The kill backstop stays armed until the worker itself answers, so a worker that ignores a cancel is still stopped.
      void sent.finally(() => { if (killTimer) clearTimeout(killTimer); }).catch(() => {});
      const reply = await Promise.race([sent, aborted]);
      if (!reply.ok) {
        // The worker's own words are never kept (a traceback can carry a prompt); this one line is the diagnosis: what failed, where, on which family.
        logger.appendLine(JSON.stringify({ event: "image.worker_failed", family: input.family, op: request.op, code: reply.code ?? "failed", ...(reply.diag ? { diag: reply.diag } : {}) }));
        // A worker that failed mid-picture may hold a half-built graph; start the next one from a fresh process.
        if (reply.code === "out_of_memory" || reply.code === "timeout" || reply.code === "worker_stopped") this.stopWorker();
        throw new ImageError(reply.code ?? "failed", MESSAGE_BY_CODE[reply.code ?? ""] ?? reply.error ?? "The picture could not be made.", STATUS_BY_CODE[reply.code ?? "failed"] ?? 500);
      }
      if (reply.peak_bytes && reply.peak_bytes > 0) refreshMeasuredPeakById("image-pool", reply.peak_bytes);
      this.lastSuccessAt = Date.now();
      return { seeds: reply.seeds ?? [input.seed], ms: reply.ms ?? 0, peakBytes: reply.peak_bytes ?? null, width: reply.width ?? null, height: reply.height ?? null };
    } finally {
      this.busy -= 1;
      lease?.detach();
      if (options.signal?.aborted) rmSync(input.outDir, { recursive: true, force: true });
      if (this.worker && this.busy === 0) this.idleTimer = setTimeout(() => { log("picture worker stopped after being idle"); this.stopWorker(); }, idleMs());
    }
  }
}

/** An H3 edit makes the picture at the size of the one it changes: each side rounded to a multiple of 16 and held to the picture limits; 1024 square when the picture's size cannot be read. */
function editSize(path: string | undefined): { width: number; height: number } {
  const dimensions = path ? (() => { try { return imageDimensions(new Uint8Array(readFileSync(path))); } catch { return null; } })() : null;
  if (!dimensions) return { width: 1024, height: 1024 };
  const fit = (side: number) => Math.min(IMAGE_MAX_SIDE, Math.max(IMAGE_MIN_SIDE, Math.round(side / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP));
  return { width: fit(dimensions.width), height: fit(dimensions.height) };
}

export const IMAGE_POOL_PEAK_BYTES = GovernorRules.imagePoolPeakBytes;

/** Decide whether the existing picture admission has room to grow to the planned two-model pool. */
export function imagePoolGrowthFits(activeRequestPeakBytes: number, status = getGovernorStatus()): boolean {
  void activeRequestPeakBytes;
  const pool = status.loaded.find((item) => item.id === "image-pool");
  const current = pool?.peakBytes ?? 0;
  const growth = Math.max(0, GovernorRules.imagePoolPeakBytes - current);
  const loaded = status.loaded.reduce((sum, item) => sum + item.peakBytes, 0);
  return loaded + growth <= status.capBytes && status.freeMemoryBytes - growth >= status.marginBytes;
}

export const imageGen = new ImageGenService();
setWarmWorkerUnload("image-pool", () => imageGen.stopIfIdle());

/** Whether the mflux path serves the image role on this computer: its weights are installed, so it, and not the ComfyUI checkpoint, answers. */
export function imageEngineActive(service: ImageGenService = imageGen): boolean { return service.supported() && service.hasModels(); }

/** Whether a request for a family could ever fit beside what is resident right now. A job that cannot is refused now with the numbers; one that only waits on another generator queues. */
export async function memoryVerdict(peak: number): Promise<{ ok: true } | { ok: false; kind?: "disk"; reason: string }> {
  const lowMemory = lowMemoryRefusal();
  if (lowMemory) return { ok: false, reason: lowMemory };
  const lowDisk = await lowDiskRefusal();
  if (lowDisk) return { ok: false, ...lowDisk };
  const disk = await diskAdmission(peak);
  if (!disk.ok) return { ok: false, kind: "disk", reason: disk.reason };
  const status = getGovernorStatus();
  const resident = status.loaded.filter((item) => item.kind === "resident").reduce((sum, item) => sum + item.peakBytes, 0);
  if (resident + peak > status.capBytes) return { ok: false, reason: `Pictures need about ${Math.ceil(peak / 1e9)} GB of free memory, and there is not enough right now. Close other big jobs, or try again in a few minutes.` };
  return { ok: true };
}

/** The role's state for /stack/v1/roles, derived and never stored. */
export function imageRoleState(service: ImageGenService = imageGen, now = Date.now()): RoleStateRecord {
  const since = new Date(now).toISOString();
  const status = service.status();
  if (status.state === "unsupported" || status.state === "off") return { state: "notInstalled", since, reason: imageAvailability(service.supported()).reason };
  if (status.state === "not-installed") return { state: "notInstalled", since };
  if (!service.workerAlive) return { state: "installed", since };
  const last = service.lastSuccess;
  if (last !== null && now - last <= READY_TTL_MS) return { state: "ready", since, checkedAt: new Date(last).toISOString() };
  return { state: "loaded", since };
}

export { familyInstalled };
