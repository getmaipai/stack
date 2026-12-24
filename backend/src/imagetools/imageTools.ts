// IMAGETOOLS-01: the Stack's image tools service, the non-generative edits
// the canvas editor needs on a picture the person already has: remove the
// background, erase an object under a painted mask (inpainting), upscale,
// resize. The model for each is a small ONNX file the Stack pins and
// verifies; the runtime is one managed Python environment (onnxruntime,
// numpy, pillow, opencv; the same uv builder as the voice engines and the
// search sidecar) and one worker process that exists only while work
// does: it starts on the first request, keeps its model for a short idle
// time (an erase session paints many strokes), then exits and gives its
// memory back. On a Mac the background is cut by Apple's on-device
// foreground finder through a 70 KB helper the Stack compiles once from
// source (`fgmask.swift`); where that is not possible the ONNX model does
// it. Nothing here opens a network connection, and no picture, mask or
// result is logged or kept beyond the request (results wait a few minutes
// in memory for the caller to fetch, then go).
//
// Safety posture: the tools act on the pixels they are handed and make no
// decision about who is in them (no face, identity or age feature exists
// here). Age and surface gates live in Home, which decides who may call
// the route at all. Every output is a fresh PNG with no EXIF, GPS or colour
// profile.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { admit, release, type GovernorHandle } from "@/lib/governor";
import { heavyGate, PausableProcess, type Lease, type PausableWorker } from "@/lib/heavyGate";
import { TreeSnapshot } from "@/lib/processTree";
import { registerOwned } from "@/lib/ownedProcesses";
import { log } from "@/lib/log";
import { MANAGED_RUNTIMES } from "@/lib/engineCatalog";
import { dataDir } from "@/lib/paths";
import { getModel } from "@/lib/modelStore";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, managedEnv, uvEnvironmentReady, uvVenvPath, uvVenvPython, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import darwinArm64Requirements from "./image-tools.darwin-arm64.requirements.txt" with { type: "file" };
import workerScript from "./image_tools_worker.py" with { type: "file" };
import helperSource from "./fgmask.swift" with { type: "file" };
import peopleHelperSource from "./personmask.swift" with { type: "file" };
import subjectsHelperSource from "./subjectmask.swift" with { type: "file" };
import faceHelperSource from "./facelandmarks.swift" with { type: "file" };

export const IMAGE_TOOLS_NAME = "image-tools";
export const IMAGE_TOOLS_VERSION = MANAGED_RUNTIMES.find((runtime) => runtime.name === IMAGE_TOOLS_NAME)?.version ?? "1.0.0";
export const IMAGE_TOOLS_OPERATIONS = ["remove_background", "erase", "upscale", "resize", "depth", "find_people", "people_mask", "erase_people", "find_subjects", "erase_subjects", "face_landmarks"] as const;
/** MAKER-A, MAKER-B and MAKER-C: the Stack's own jobs call these (clip_track with a folder of clip frames, emotion_bake with the pose pictures the orchestrator made, pack_assemble with a staging folder); it is not on the picture-upload route, so it stays out of IMAGE_TOOLS_OPERATIONS (which that route and the status list publish). */
export const IMAGE_TOOLS_INTERNAL_OPERATIONS = ["clip_track", "emotion_bake", "pack_assemble", "shapes_bake"] as const;
export type ImageToolOperation = typeof IMAGE_TOOLS_OPERATIONS[number] | typeof IMAGE_TOOLS_INTERNAL_OPERATIONS[number];

/** The pinned model records the worker loads, by the name the worker uses. */
export const IMAGE_TOOL_MODEL_IDS = { isnet: "image-tool-isnet-general", lama: "image-tool-lama-big", esrgan: "image-tool-realesrgan-general-x4v3", depth: "image-tool-depth-anything-v2-small" } as const;
export const LOOK_MODEL_ID = "image-tool-yolox-nano";
export const LOOK_ALL_MODEL_ID = "image-tool-yolox-s";
/** PLACE-01: the place fingerprint model; installed with Look (component tool-look). */
export const PLACE_MODEL_ID = "image-tool-dinov2-base";
/** What the worker holds at its largest (IS-Net on CPU peaked at 3.2 GB in the bench, plus the decoded picture), asked of the governor while the worker lives. */
export const IMAGE_TOOLS_ESTIMATED_BYTES = 4 * 1_073_741_824;
/** Megapixels each tool accepts; the worker enforces them and says them in words. Mirrored here so the status route and the docs state them once. */
export const IMAGE_TOOL_LIMITS = { remove_background_in: 25, erase_in: 25, upscale_in: 6, upscale_out: 36, resize_out: 36 } as const;
const idleMs = (): number => Number(process.env.IMAGE_TOOLS_IDLE_MS ?? 120_000);
const DEADLINE_MS: Record<ImageToolOperation, number> = { remove_background: 120_000, erase: 120_000, upscale: 300_000, resize: 60_000, depth: 120_000, find_people: 60_000, people_mask: 60_000, erase_people: 120_000, find_subjects: 120_000, erase_subjects: 180_000, face_landmarks: 60_000, clip_track: 300_000, emotion_bake: 300_000, pack_assemble: 600_000, shapes_bake: 300_000 };
const RESULT_KEEP = 6;
const RESULT_TTL_MS = 10 * 60_000;

/** A refusal or failure with a stable code and a status the route returns; the message says what happened and what to do. */
export class ImageToolError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}
const STATUS_BY_CODE: Record<string, number> = { face_unavailable: 422, too_large: 413, bad_scale: 422, bad_operation: 422, mask_required: 422, frames_required: 422, size_mismatch: 422, pose_missing: 422, landmarks_required: 422, bad_landmarks: 422, staging_incomplete: 422, clip_mismatch: 422, loader_check: 422, over_budget: 413, bad_params: 422, mask_empty: 422, mask_too_big: 422, size_required: 422, no_subject: 422, no_subjects: 422, no_people: 422, people_unavailable: 422, people_required: 422, subjects_unavailable: 422, subjects_required: 422, model_missing: 503, engine_unavailable: 422, engine_failed: 500, out_of_memory: 507, failed: 500 };

export function imageToolsRequirementsFileFor(platform = process.platform, arch = process.arch): string | null {
  if (platform === "darwin" && arch === "arm64") return darwinArm64Requirements;
  return null;
}
export function imageToolsRoot(): string { return engineTagRoot(IMAGE_TOOLS_NAME, IMAGE_TOOLS_VERSION); }
export function imageToolsProof(): string { return join(uvVenvPath(imageToolsRoot()), "lib", "python3.12", "site-packages", "onnxruntime", "__init__.py"); }
export function imageToolsHelperPath(): string { return join(imageToolsRoot(), "fgmask"); }
export function imageToolsPeopleHelperPath(): string { return join(imageToolsRoot(), "personmask"); }
export function imageToolsSubjectsHelperPath(): string { return join(imageToolsRoot(), "subjectmask"); }
export function imageToolsFaceHelperPath(): string { return join(imageToolsRoot(), "facelandmarks"); }
export function imageToolsTmpDir(): string { return join(dataDir, "tmp", "imagetools"); }
/** The managed environment the image tools and Look share (LOOK-01 runs in it too, as its own worker). */
export function imageToolsEnvironmentSpec(): UvEnvironmentSpec { return spec(); }
function spec(): UvEnvironmentSpec { return { name: IMAGE_TOOLS_NAME, version: IMAGE_TOOLS_VERSION, root: imageToolsRoot(), requirements: imageToolsRequirementsFileFor(), proof: imageToolsProof() }; }

/** The installed, verified model file for one tool, or null. */
export function imageToolModelPath(id: string): string | null {
  const record = getModel(id);
  return record?.modelPath && record.verifiedAt && existsSync(record.modelPath) ? record.modelPath : null;
}

/** Compiles Apple's foreground finder helper once, when the Mac has `swiftc` (the Xcode command line tools); null elsewhere, and the ONNX model is used. */
export async function ensureHelper(): Promise<string | null> {
  return compileHelper(imageToolsHelperPath(), "fgmask.swift", helperSource);
}

/** IMGEDIT-01: the same for the person finder (Apple's person instance mask, macOS 14 and later), the other half of "remove that person". */
export async function ensurePeopleHelper(): Promise<string | null> {
  return compileHelper(imageToolsPeopleHelperPath(), "personmask.swift", peopleHelperSource);
}

/** IMG-OPS-07: foreground instances plus Vision person/animal labels (macOS 14+). */
export async function ensureSubjectsHelper(): Promise<string | null> {
  return compileHelper(imageToolsSubjectsHelperPath(), "subjectmask.swift", subjectsHelperSource);
}

/** FACE-LM-01: Apple's face landmarks (where the largest face, its eyes and its mouth are); it asks for no age, identity or recognition. */
export async function ensureFaceHelper(): Promise<string | null> {
  return compileHelper(imageToolsFaceHelperPath(), "facelandmarks.swift", faceHelperSource);
}

async function compileHelper(target: string, sourceName: string, bundled: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  if (existsSync(target)) return target;
  const swiftc = Bun.which("swiftc");
  if (!swiftc) return null;
  mkdirSync(imageToolsRoot(), { recursive: true });
  const source = join(imageToolsRoot(), sourceName);
  writeFileSync(source, await Bun.file(bundled).text());
  const cache = join(imageToolsRoot(), "swift-cache");
  mkdirSync(cache, { recursive: true });
  const child = Bun.spawn([swiftc, "-O", source, "-o", target], { stdout: "pipe", stderr: "pipe", env: { ...managedEnv(), CLANG_MODULE_CACHE_PATH: cache } });
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) { rmSync(target, { force: true }); log("image tools: the Apple foreground helper did not compile (exit %d): %s", code, err.trim().split("\n").slice(-2).join(" | ")); return null; }
  chmodSync(target, 0o755);
  return target;
}

export interface WorkerRequest { id: string; op: ImageToolOperation; input: string; output: string; mask?: string; params: Record<string, unknown>; models: Record<string, string | null>; helper: string | null; people_helper?: string | null; face_helper?: string | null; subjects_helper?: string | null; }
/** One person Apple's on-device finder saw: a number (the order the finder gave), and a box as fractions of the picture. */
/** What the Apple face helper prints (fractions of the picture, origin top-left), plus the time the helper took. */
export interface FaceHelperReport { found: boolean; x?: number; y?: number; w?: number; h?: number; left_eye?: { x: number; y: number }; right_eye?: { x: number; y: number }; mouth?: { x: number; y: number }; confidence?: number; compute_ms?: number }
/** The `face_landmarks` answer: always these keys; a picture with no face is `found: false` with nulls, never an error. Left and right are as seen in the picture. */
export interface FaceLandmarks { found: boolean; box: { x: number; y: number; w: number; h: number } | null; left_eye: { x: number; y: number } | null; right_eye: { x: number; y: number } | null; mouth: { x: number; y: number } | null; confidence: number; compute_ms: number }
const unit = (value: unknown): number => { const n = typeof value === "number" && Number.isFinite(value) ? value : 0; return Math.min(1, Math.max(0, n)); };
const pt = (value: { x: number; y: number } | undefined): { x: number; y: number } | null => (value ? { x: unit(value.x), y: unit(value.y) } : null);
/** The one strict shape; anything else the helper might print is dropped here. */
export function shapeFace(report: FaceHelperReport | undefined): FaceLandmarks {
  const computeMs = typeof report?.compute_ms === "number" && Number.isFinite(report.compute_ms) ? report.compute_ms : 0;
  const left = pt(report?.left_eye), right = pt(report?.right_eye), mouth = pt(report?.mouth);
  if (!report?.found || !left || !right || !mouth) return { found: false, box: null, left_eye: null, right_eye: null, mouth: null, confidence: 0, compute_ms: computeMs };
  return { found: true, box: { x: unit(report.x), y: unit(report.y), w: unit(report.w), h: unit(report.h) }, left_eye: left, right_eye: right, mouth, confidence: unit(report.confidence), compute_ms: computeMs };
}
export interface PersonBox { id: number; x: number; y: number; w: number; h: number; area: number }
export interface SubjectBox extends PersonBox { kind?: "person" | "animal" | "object"; label?: string }
export interface LookDetection { label: string; score: number; box: number[] }
/** The answer of `clip_track`: m is one [a, b, tx, c, d, ty] per frame (rest-picture pixels to frame pixels), res the grey residual left, cc the correlation, low the frame numbers under the confidence. */
export interface ClipTrack { m: number[][]; res: number[]; cc: number[]; low: number[]; frames: number }
/** One letter's measurements in a `shapes_bake` set report (percent of face height unless named px). */
export interface ShapesBakeLetter { opening_pct: number; teeth_pct: number; upper_lip_error_pct: number; raw: { nose_drift_px: number; upper_lip_drift_px: number }; chin_px: number; neck_px: number; min_jacobian: number; target_pct?: number; delta_pct?: number }
export interface ShapesBakeSet {
  set: "calm" | "shout"; ok: boolean; reasons: string[]; letters: Record<string, ShapesBakeLetter>; made: string[]; opening_peak_pct: number; opening_range_pct: [number, number];
  upper_lip_error_peak_pct: number; chin_peak_px_480: number; neck_peak_px_480: number; displacement_limit_px_480: number; min_jacobian: number; chin_hold: boolean;
  without_chin_hold: { chin_peak_px_480: number; neck_peak_px_480: number; min_jacobian: number };
  meta: { tx: number; ty: number; tw: number; th: number; cols: number; base: number; ts: number[]; nt: number; region: number[]; flowHalf: number[]; flowScale: number; letters: string };
  atlas: { width: number; height: number; tiles: number }; flow_bytes: number;
}
/** The answer of `shapes_bake` (the same JSON is written as `<output_dir>/report.json`): ok only when every set passed its validators, reasons say what failed and what to do. */
/** One letter's measurements on the stylised (cartoon) path: the cavity height in px and in percent of the face height (eye line to chin). */
export interface ShapesBakeStylisedLetter { opening_px: number; opening_pct: number; drift: { dx_px: number; dy_px: number } }
/** A set of the stylised path: the baked in-betweens live in the atlas, so there is no flow, chin or jacobian measure. */
export interface ShapesBakeStylisedSet {
  set: "calm" | "shout"; ok: boolean; reasons: string[]; letters: Record<string, ShapesBakeStylisedLetter>; made: string[]; opening_peak_pct: number; opening_range_pct: [number, number]; rest_line_pct: number;
  face_height_px: number; dark_limit: number; edge_alpha_max: number; max_inbetween_step: number;
  meta: { tw: number; th: number; cols: number; box: number[]; letters: string; ts: number[]; base: number }; atlas: { width: number; height: number; tiles: number };
}
export interface ShapesBakeReport { ok: boolean; reasons: string[]; picture: [number, number]; face_height_px: number; region: number[]; tile: number[]; sets: Partial<Record<"calm" | "shout", ShapesBakeSet>> }
/** The report of `shapes_bake` with `path: "stylised"` (written the same way as `<output_dir>/report.json`). */
export interface ShapesBakeStylisedReport { ok: boolean; reasons: string[]; path: "stylised"; picture: [number, number]; mouth_box: number[]; face_height_px: number; sets: Partial<Record<"calm" | "shout", ShapesBakeStylisedSet>> }
export interface WorkerReply { id: string | null; ok: boolean; code?: string; error?: string; width?: number; height?: number; engine?: string; model?: string; ms?: number; crop_px?: number; people?: PersonBox[]; subjects?: SubjectBox[]; face?: FaceHelperReport; m?: number[][]; res?: number[]; cc?: number[]; low?: number[]; frames?: number; data?: Record<string, unknown>; report?: ShapesBakeReport | ShapesBakeStylisedReport; }
export interface WorkerHandle { send(request: WorkerRequest, deadlineMs: number): Promise<WorkerReply>; kill(graceMs?: number): void; exited: Promise<number>; /** ISOLATION-01: the process, for the gate that stops it while chat is working (absent on a scripted worker). */ pausable?: PausableWorker; }

export interface ImageToolsDeps {
  requirements: () => string | null;
  ensureEnvironment: (onProgress: (phase: string) => void) => Promise<void>;
  ensureHelper: () => Promise<string | null>;
  ensurePeopleHelper?: () => Promise<string | null>;
  ensureSubjectsHelper?: () => Promise<string | null>;
  ensureFaceHelper?: () => Promise<string | null>;
  spawn: () => Promise<WorkerHandle>;
  modelPath: (id: string) => string | null;
  /** Holds the memory the worker may use; a string is a refusal. */
  hold: (signal?: AbortSignal) => Promise<{ release(): void } | string>;
  tmpDir: () => string;
  detectSubjects?: (image: Uint8Array) => Promise<{ detections: LookDetection[]; status?: string }>;
}

export const defaultImageToolsDeps: ImageToolsDeps = {
  requirements: () => imageToolsRequirementsFileFor(),
  ensureEnvironment: (onProgress) => ensureUvEnvironment(spec(), onProgress),
  ensureHelper,
  ensurePeopleHelper,
  ensureSubjectsHelper,
  ensureFaceHelper,
  modelPath: imageToolModelPath,
  tmpDir: imageToolsTmpDir,
  detectSubjects: async (image) => (await import("@/look/look")).lookService.detectAllWithStatus(image),
  hold: async (signal) => {
    const request = { id: "image-tools", kind: "jit" as const, requestedBytes: IMAGE_TOOLS_ESTIMATED_BYTES, pinned: true };
    const answer = await admit(request);
    let handle: GovernorHandle;
    if ("refused" in answer) return answer.reason;
    if ("queued" in answer) {
      const settled = await Promise.race([answer.admitted, new Promise<{ refused: true; reason: string }>((resolve) => { signal?.addEventListener("abort", () => resolve({ refused: true, reason: "Cancelled." }), { once: true }); })]);
      if ("refused" in settled) return settled.reason;
      handle = settled;
    } else handle = answer;
    return { release: () => release(handle) };
  },
  spawn: async () => {
    const root = imageToolsRoot();
    const script = join(root, "image_tools_worker.py");
    writeFileSync(script, await Bun.file(workerScript).text());
    const env = managedEnv({ PYTHONUNBUFFERED: "1", HF_HUB_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1" });
    delete env.HF_TOKEN; delete env.HUGGING_FACE_HUB_TOKEN;
    const child = Bun.spawn([process.env.IMAGE_TOOLS_PYTHON ?? uvVenvPython(root), "-I", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    return workerHandle(child);
  },
};

/** Wraps a spawned worker in the one-request-at-a-time line protocol. */
export function workerHandle(child: { pid?: number; stdin: { write(data: string): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }): WorkerHandle {
  const waiting = new Map<string, (reply: WorkerReply) => void>();
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let stderrTail = "";
  void (async () => { for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) stderrTail = (stderrTail + new TextDecoder().decode(chunk)).slice(-800); })().catch(() => {});
  void (async () => {
    let buffer = "";
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
        if (!line.startsWith("{")) continue;
        try { const reply = JSON.parse(line) as WorkerReply & { ready?: boolean }; if (reply.ready) ready(); else if (reply.id && waiting.get(reply.id)) waiting.get(reply.id)!(reply); } catch { /* not a reply */ }
      }
    }
  })().catch(() => {});
  const exited = child.exited.then((code) => { for (const [id, resolve] of waiting) resolve({ id, ok: false, code: "worker_stopped", error: `The image tool stopped (${stderrTail.trim().split("\n").slice(-1)[0] ?? `exit ${code}`}). Try again.` }); waiting.clear(); return code; });
  const pausable = new PausableProcess(child.pid ?? null, child.exited);
  const tree = new TreeSnapshot(child.pid ?? -1); tree.refresh();
  const owned = registerOwned("image-tools-worker", tree);
  const stopTree = (graceMs: number) => pausable.killAfterResume(() => { const members = tree.refresh().length; void tree.stopAll(graceMs).then(() => { owned.finished(); const survivors = tree.survivors().length; if (members > 1) log(JSON.stringify({ event: "worker.tree_stopped", role: "image-tools", members, survivors })); }); });
  return {
    exited,
    pausable,
    kill: (graceMs = 2_000) => stopTree(graceMs),
    send: async (request, deadlineMs) => {
      await Promise.race([started, exited.then(() => {})]);
      return await new Promise<WorkerReply>((resolve) => {
        tree.refresh(); owned.refresh();
        const timer = pausable.deadline(deadlineMs, () => { waiting.delete(request.id); stopTree(2_000); resolve({ id: request.id, ok: false, code: "failed", error: "The picture took too long to process and was stopped. Try a smaller picture." }); });
        waiting.set(request.id, (reply) => { timer.clear(); waiting.delete(request.id); resolve(reply); });
        child.stdin.write(`${JSON.stringify(request)}\n`); child.stdin.flush?.();
      });
    },
  };
}

export interface ImageToolInput { operation: ImageToolOperation; image: Uint8Array; mask?: Uint8Array; params?: Record<string, unknown>; }
export interface ImageToolResult { track?: ClipTrack; shapes?: ShapesBakeReport | ShapesBakeStylisedReport; /** emotion_bake and pack_assemble: the report the worker wrote next to its files; no picture comes back. */ data?: Record<string, unknown>; png: Uint8Array; width: number; height: number; engine: string; model: string; ms: number; operation: ImageToolOperation; people?: PersonBox[]; subjects?: SubjectBox[]; face?: FaceLandmarks; status?: string }
export type ImageToolsState = "unsupported" | "needs-setup" | "building" | "idle" | "running";

export class ImageToolsService {
  private worker: WorkerHandle | null = null;
  private holder: { release(): void } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private building: string | null = null;
  private busy = 0;
  private helper: string | null | undefined;
  private peopleHelper: string | null | undefined;
  private subjectsHelper: string | null | undefined;
  private faceHelper: string | null | undefined;
  constructor(private readonly deps: ImageToolsDeps = defaultImageToolsDeps) {}

  status(): { state: ImageToolsState; phase: string | null; vision: boolean; people: boolean; subjects: boolean; models: Record<string, boolean>; limits: typeof IMAGE_TOOL_LIMITS; operations: ImageToolOperation[]; reason: string | null } {
    const supported = !!this.deps.requirements();
    const models = Object.fromEntries(Object.entries(IMAGE_TOOL_MODEL_IDS).map(([name, id]) => [name, this.deps.modelPath(id) !== null]));
    const state: ImageToolsState = !supported ? "unsupported" : this.building ? "building" : this.busy > 0 ? "running" : this.worker ? "idle" : "needs-setup";
    return { state, phase: this.building, vision: !!this.helper, people: !!this.peopleHelper, subjects: !!this.subjectsHelper, models, limits: IMAGE_TOOL_LIMITS, operations: [...IMAGE_TOOLS_OPERATIONS], reason: supported ? null : `The image tools are not available on ${process.platform} ${process.arch} yet.` };
  }

  /** Runs one edit, one at a time. Throws an ImageToolError that says what to do. */
  run(input: ImageToolInput, options: { signal?: AbortSignal; onStatus?: (status: string) => void; jobId?: string } = {}): Promise<ImageToolResult> {
    const next = this.chain.then(() => this.execute(input, options), () => this.execute(input, options));
    this.chain = next.catch(() => {});
    return next;
  }

  private async ensureWorker(onStatus: (status: string) => void, signal?: AbortSignal): Promise<WorkerHandle> {
    if (this.worker) return this.worker;
    if (!this.deps.requirements()) throw new ImageToolError("unsupported", `The image tools are not available on ${process.platform} ${process.arch} yet.`, 503);
    onStatus("setting up the image tools (first time only)");
    try {
      await this.deps.ensureEnvironment((phase) => { this.building = phase; onStatus(`setting up the image tools: ${phase}`); });
    } catch (error) {
      throw new ImageToolError("setup_failed", `The image tools could not be set up: ${error instanceof Error ? error.message : String(error)}. Check this computer's internet connection and try again.`, 503);
    } finally { this.building = null; }
    if (this.helper === undefined) this.helper = await this.deps.ensureHelper().catch(() => null);
    if (this.peopleHelper === undefined) this.peopleHelper = this.deps.ensurePeopleHelper ? await this.deps.ensurePeopleHelper().catch(() => null) : null;
    if (this.subjectsHelper === undefined) this.subjectsHelper = this.deps.ensureSubjectsHelper ? await this.deps.ensureSubjectsHelper().catch(() => null) : null;
    if (this.faceHelper === undefined) this.faceHelper = this.deps.ensureFaceHelper ? await this.deps.ensureFaceHelper().catch(() => null) : null;
    onStatus("making room");
    const held = await this.deps.hold(signal);
    if (typeof held === "string") throw new ImageToolError("no_memory", `There is not enough free memory for the image tools right now (${held}). Close something heavy or wait for a render to finish, then try again.`, 503);
    try {
      const worker = await this.deps.spawn();
      this.worker = worker; this.holder = held;
      void worker.exited.then(() => { if (this.worker === worker) this.stopWorker(); });
      return worker;
    } catch (error) {
      held.release();
      throw new ImageToolError("failed", `The image tools could not start: ${error instanceof Error ? error.message : String(error)}.`, 500);
    }
  }

  private stopWorker(graceMs = 5_000): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const worker = this.worker; this.worker = null;
    worker?.kill(graceMs);
    this.holder?.release(); this.holder = null;
  }

  /** Stops the worker now (shutdown, or a test). */
  stop(): void { this.stopWorker(); }

  /** Stops the worker only when it is loaded and not working (the memory watchdog's way to give memory back); true when it stopped one. */
  stopIfIdle(): boolean {
    if (!this.worker || this.busy > 0) return false;
    this.stopWorker();
    return true;
  }

  private async execute(input: ImageToolInput, options: { signal?: AbortSignal; onStatus?: (status: string) => void; jobId?: string }): Promise<ImageToolResult> {
    const onStatus = options.onStatus ?? (() => {});
    if (options.signal?.aborted) throw new ImageToolError("cancelled", "Cancelled.", 499);
    if (!(IMAGE_TOOLS_OPERATIONS as readonly string[]).includes(input.operation) && !(IMAGE_TOOLS_INTERNAL_OPERATIONS as readonly string[]).includes(input.operation)) throw new ImageToolError("bad_operation", `The operation must be one of ${[...IMAGE_TOOLS_OPERATIONS, ...IMAGE_TOOLS_INTERNAL_OPERATIONS].join(", ")}.`, 422);
    this.busy += 1;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const dir = this.deps.tmpDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stem = join(dir, crypto.randomUUID());
    const files = [`${stem}.in`, `${stem}.mask`, `${stem}.out.png`, `${stem}.out.png.prepared.png`];
    let lease: Lease | undefined;
    try {
      const worker = await this.ensureWorker(onStatus, options.signal);
      // A cut-out computes in 0.2 to 0.3 s and a face find in about 0.1 s (measured: 85 to 121 ms over 10 runs), so neither is stopped for a chat, a picture question or a voice request; every other operation yields as before.
      if (input.operation !== "remove_background" && input.operation !== "face_landmarks") lease = heavyGate.attach({ role: "imagetools", jobId: options.jobId, worker: worker.pausable });
      const needed = input.operation === "erase" || input.operation === "erase_people" || input.operation === "erase_subjects" ? ["lama"] : input.operation === "upscale" ? ["esrgan"] : input.operation === "remove_background" ? ["isnet"] : input.operation === "depth" ? ["depth"] : [];
      const models = Object.fromEntries(Object.entries(IMAGE_TOOL_MODEL_IDS).map(([name, id]) => [name, this.deps.modelPath(id)]));
      for (const name of needed) {
        // Apple's finder needs no model; the ONNX one is the fallback and is required only when no helper exists or the engine is forced.
        if (name === "isnet" && this.helper && (input.params?.engine ?? "auto") !== "isnet") continue;
        if (!models[name]) throw new ImageToolError("model_missing", `The ${name === "lama" ? "erase" : name === "esrgan" ? "upscale" : name === "depth" ? "depth" : "background"} model is not installed yet. Install the image tools from Home's Engines page, then try again.`, 503);
      }
      writeFileSync(files[0]!, input.image);
      if (input.mask) writeFileSync(files[1]!, input.mask);
      onStatus("working on the picture");
      const aborted = new Promise<never>((_, reject) => options.signal?.addEventListener("abort", () => { this.stopWorker(2_000); reject(new ImageToolError("cancelled", "Cancelled.", 499)); }, { once: true }));
      let params = input.params ?? {};
      let lookStatus: string | undefined;
      if (input.operation === "find_subjects") {
        try {
          if (!this.deps.detectSubjects) throw new Error("Look integration is unavailable");
          const result = await this.deps.detectSubjects(input.image);
          params = { ...params, look_detections: result.detections };
          if (result.status) { lookStatus = result.status; onStatus(lookStatus); }
        } catch {
          lookStatus = "Look is not ready; subjects are labeled as objects.";
          onStatus(lookStatus);
        }
      }
      const reply = await Promise.race([worker.send({ id: crypto.randomUUID(), op: input.operation, input: files[0]!, output: files[2]!, ...(input.mask ? { mask: files[1]! } : {}), params, models, helper: this.helper ?? null, people_helper: this.peopleHelper ?? null, subjects_helper: this.subjectsHelper ?? null, face_helper: this.faceHelper ?? null } as WorkerRequest, DEADLINE_MS[input.operation]), aborted]);
      if (!reply.ok) throw new ImageToolError(reply.code ?? "failed", reply.error ?? "The picture could not be processed.", STATUS_BY_CODE[reply.code ?? "failed"] ?? 500);
      if (input.operation === "clip_track") {
        const track: ClipTrack = { m: reply.m ?? [], res: reply.res ?? [], cc: reply.cc ?? [], low: reply.low ?? [], frames: reply.frames ?? (reply.m?.length ?? 0) };
        return { png: new Uint8Array(0), track, width: reply.width ?? 0, height: reply.height ?? 0, engine: reply.engine ?? "ecc", model: reply.model ?? "none", ms: reply.ms ?? 0, operation: input.operation };
      }
      if (input.operation === "emotion_bake" || input.operation === "pack_assemble") {
        return { png: new Uint8Array(0), data: reply.data ?? {}, width: reply.width ?? 0, height: reply.height ?? 0, engine: reply.engine ?? "opencv", model: reply.model ?? "none", ms: reply.ms ?? 0, operation: input.operation };
      }
      if (input.operation === "face_landmarks") {
        return { png: new Uint8Array(0), face: shapeFace(reply.face), width: reply.width ?? 0, height: reply.height ?? 0, engine: reply.engine ?? "apple-vision", model: reply.model ?? "VNDetectFaceLandmarksRequest", ms: reply.ms ?? 0, operation: input.operation };
      }
      if (input.operation === "shapes_bake") {
        if (!reply.report) throw new ImageToolError("failed", "The mouth baker returned no report. Try again.", 500);
        return { png: new Uint8Array(0), shapes: reply.report, width: reply.width ?? 0, height: reply.height ?? 0, engine: reply.engine ?? "dis", model: reply.model ?? "none", ms: reply.ms ?? 0, operation: input.operation };
      }
      const png = new Uint8Array(readFileSync(files[2]!));
      return { png, width: reply.width ?? 0, height: reply.height ?? 0, engine: reply.engine ?? "unknown", model: reply.model ?? "unknown", ms: reply.ms ?? 0, operation: input.operation, ...(reply.people ? { people: reply.people } : {}), ...(reply.subjects ? { subjects: reply.subjects.map((subject) => classifySubject(subject, (params.look_detections as LookDetection[] | undefined) ?? [])) } : {}), ...(lookStatus ? { status: lookStatus } : {}) } as ImageToolResult;
    } finally {
      for (const file of files) rmSync(file, { force: true });
      lease?.detach();
      this.busy -= 1;
      if (this.worker && this.busy === 0) this.idleTimer = setTimeout(() => { log("image tools worker stopped after being idle"); this.stopWorker(); }, idleMs());
    }
  }
}

const ANIMAL_LABELS = new Set(["bird", "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe"]);
function classifySubject(subject: SubjectBox, detections: LookDetection[]): SubjectBox {
  const [x, y, w, h] = [subject.x, subject.y, subject.w, subject.h];
  let best: LookDetection | undefined, bestIou = 0;
  for (const detection of detections) {
    const [dx = 0, dy = 0, dw = 0, dh = 0] = detection.box;
    const iw = Math.max(0, Math.min(x + w, dx + dw) - Math.max(x, dx));
    const ih = Math.max(0, Math.min(y + h, dy + dh) - Math.max(y, dy));
    const intersection = iw * ih, union = w * h + dw * dh - intersection;
    const iou = union > 0 ? intersection / union : 0;
    if (iou > bestIou) { bestIou = iou; best = detection; }
  }
  const label = bestIou > 0 ? best?.label : undefined;
  return { ...subject, kind: label === "person" ? "person" : label && ANIMAL_LABELS.has(label) ? "animal" : "object", ...(label ? { label } : {}) };
}

export const imageTools = new ImageToolsService();

/** Removes any picture a crash left in the temporary folder; called once when the Stack starts. */
export function sweepImageToolsTmp(dir = imageToolsTmpDir()): void {
  try { for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true, recursive: true }); } catch { /* nothing there */ }
}

/** Results wait a few minutes in memory for the caller to fetch, newest six, and are never written to disk or logged. */
const results = new Map<string, { result: ImageToolResult; at: number }>();
export function keepResult(id: string, result: ImageToolResult): void {
  const now = Date.now();
  for (const [key, value] of results) if (now - value.at > RESULT_TTL_MS) results.delete(key);
  results.set(id, { result, at: now });
  while (results.size > RESULT_KEEP) results.delete(results.keys().next().value as string);
}
export function takeResult(id: string): ImageToolResult | null { return results.get(id)?.result ?? null; }
export function dropResult(id: string): void { results.delete(id); }

/** The request bytes wait here between the route and the job runner, so a picture never sits in a job record or on the event feed. */
const pending = new Map<string, ImageToolInput>();
export function stashInput(token: string, input: ImageToolInput): void { pending.set(token, input); }
export function unstashInput(token: string): ImageToolInput | null { const input = pending.get(token) ?? null; pending.delete(token); return input; }
