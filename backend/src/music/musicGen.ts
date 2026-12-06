// MUSIC-GEN-01: the Stack's music generation service. ACE-Step 1.5 (MIT, pinned
// by commit and checksum) runs in process inside one managed Python 3.12
// environment (the same uv builder as the voice engines, ComfyUI, the image
// tools and video) and one worker process that exists only while music work
// does: it starts on the first song, keeps its models for five idle minutes
// (songs come in bursts of edits), then exits and gives its memory back. Never
// resident at boot. The weights are pinned model records (a directory of the
// DiT, the text encoder, the VAE and the 1.7B planning LM, plus the 0.6B
// planning LM as a second record), so the worker needs no network at run time
// and runs with HF_HUB_OFFLINE=1. Design and every measurement: Home
// docs/design/music-generation-2026-10-17.md.
//
// Memory: a song holds one governor admission (MUSIC_PEAK_BYTES) from the first
// byte loaded to the last sample written. The job queue takes that admission
// before this service is called; this file never talks to the governor for a
// run. An edit (trim, fade, loudness) is CPU only and takes no admission, but it
// goes through the same chain as a song so the worker is never shared.
//
// Safety posture: the model has no filter and the Stack makes no decision about
// who is asking. The Stack enforces what it can know: the hard limits, the tier,
// and that a source track is one this Stack made (music/provenance.ts). Age and
// surface gates, the minor line on every description, lyric and title, and the
// no-real-voice line live in Home, where the person is known.
import { volumeReadyFor } from "@/lib/volumeGuard";
import { engineIdleMs } from "@/lib/engineIdle";
import { lowMemoryRefusal } from "@/lib/memoryState";
import { nextShorterSeconds } from "@/music/memoryFit";
import { lowDiskRefusal } from "@/lib/diskState";
import { diskAdmission } from "@/lib/diskState";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { heavyGate, PausableProcess, type Lease, type PausableWorker } from "@/lib/heavyGate";
import { TreeSnapshot } from "@/lib/processTree";
import { registerOwned } from "@/lib/ownedProcesses";
import { forgetLoadedItem, setIdleTtlSeconds, setWarmWorkerUnload } from "@/lib/governor";
import { installedEnginePin, MANAGED_RUNTIMES } from "@/lib/engineCatalog";
import { ensureEngine } from "@/lib/engineInstall";
import { getGovernorStatus } from "@/lib/governor";
import { log } from "@/lib/log";
import { getModel } from "@/lib/modelStore";
import { STACK_MUSIC_LM_06_ID, STACK_MUSIC_LM_4B_ID, STACK_MUSIC_MODEL_ID, STACK_MUSIC_SFT_CONFIG_ID, STACK_MUSIC_SFT_ID, STACK_MUSIC_WHISPER_ID, STACK_MUSIC_XL_CONFIG_ID, STACK_MUSIC_XL_ID } from "@/lib/modelCatalog";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, managedEnv, uvEnvironmentReady, uvVenvPath, uvVenvPython, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import type { RoleStateRecord } from "@/roles";
import { READY_TTL_MS } from "@/roles";
import darwinArm64Requirements from "./music-gen.darwin-arm64.requirements.txt" with { type: "file" };
import workerScript from "./music_worker.py" with { type: "file" };
import finishAudioModule from "./finish_audio.py" with { type: "file" };

/** One loudness for every finished song, whatever engine made it: about -14 LUFS integrated with a true peak at or under -1 dB. */
export const SONG_FINISH = { lufs: -14, true_peak_db: -1 } as const;

export const MUSIC_GEN_NAME = "music-gen";
export const MUSIC_GEN_VERSION = MANAGED_RUNTIMES.find((runtime) => runtime.name === MUSIC_GEN_NAME)?.version ?? "ca1e85f";

/** Hard ceilings in the Stack, not settings. */
export const MUSIC_MIN_SECONDS = 10;
export const MUSIC_DEFAULT_SECONDS = 60;
export const MUSIC_MAX_TEXT_CHARS = 4000;
export const MUSIC_MIN_BPM = 30;
export const MUSIC_MAX_BPM = 300;
export const MUSIC_MAX_SOURCE_BYTES = 40 * 1024 * 1024;
export const MUSIC_MIN_EXTEND_SECONDS = 5;
export const MUSIC_MAX_EXTEND_SECONDS = 120;
export const MUSIC_QUEUE_MAX = 4;
/** The measured peak memory footprint of a whole song through this worker (tiled decode, 2 GB MLX cache): 27 to 29 GB for quick songs up to
 * 120 s and 30 to 32 GB for detailed songs up to 240 s on the Studio, 2026-10-17 (Home's note, section 4.2). One admission covers the worst
 * case with a gigabyte of margin. */
export const MUSIC_PEAK_BYTES = 33_000_000_000;
/** The same for a song made with an XL song model (Boost or Max), which the worker runs in float32: 45.1 GB for Boost and 50.3 GB for Max measured
 * on the Studio, 2026-11-02 (40 s songs), with a gigabyte and a half of margin. */
export const MUSIC_XL_PEAK_BYTES = 52_000_000_000;
export function musicPeakBytes(dit?: string, transcribe = false): number { const peak = dit === MUSIC_XL_DIT || dit === MUSIC_SFT_DIT ? MUSIC_XL_PEAK_BYTES : MUSIC_PEAK_BYTES; return peak + (transcribe ? 2_000_000_000 : 0); }
/** What a warm worker (models loaded, between songs) already holds: 21 to 25 GB measured on the Studio, the low end taken. A song
 * on a warm worker only needs the rest of its peak; asking for the whole peak again counted the loaded models twice and refused a
 * second song (an edit right after a song) on a Mac with 50 GB free (MUSIC-GEN-06, 2026-10-17). */
export const MUSIC_WARM_RESIDENT_BYTES = 21_000_000_000;
/** The admission a song asks the governor for now: the whole peak on a cold start, the rest of it on a warm worker. */
export function musicAdmissionBytes(warm: boolean = musicGen.workerAlive, dit?: string, transcribe = false): number {
  const peak = musicPeakBytes(dit, transcribe);
  return warm ? peak - MUSIC_WARM_RESIDENT_BYTES : peak;
}
/** Tiers that run music; p16 and p32 keep it in `notAvailable`. */
export const MUSIC_TIERS = ["p64", "p128"] as const;
/** The longest song per tier; also passed to the worker as MUSIC_MAX_SECONDS. */
export const MUSIC_MAX_SECONDS: Record<(typeof MUSIC_TIERS)[number], number> = { p64: 120, p128: 240 };
export type MusicQuality = "quick" | "detailed" | "max";
/** What each tier offers: p128 all three (default detailed), p64 quick only. quick is Standard, detailed is Boost, max is Max. */
export const MUSIC_QUALITY: Record<(typeof MUSIC_TIERS)[number], { offered: MusicQuality[]; default: MusicQuality }> = {
  p64: { offered: ["quick"], default: "quick" },
  p128: { offered: ["quick", "detailed", "max"], default: "detailed" },
};
/** The planning LM each quality loads. */
export const MUSIC_LM: Record<MusicQuality, string> = { quick: "acestep-5Hz-lm-0.6B", detailed: "acestep-5Hz-lm-1.7B", max: "acestep-5Hz-lm-4B" };
/** Max songs run the XL SFT model for this many steps at this guidance (2026-11-02 listening test, float32). */
export const MUSIC_MAX_STEPS = 70;
export const MUSIC_MAX_GUIDANCE = 3;
const idleMs = (): number => engineIdleMs("music");
const deadlineMs = (): number => Number(process.env.MUSIC_DEADLINE_MS ?? 10 * 60_000);
/** MLX's buffer cache is capped at 2 GB in the worker (Home's note, section 3). */
const CACHE_GB = 2;

export class MusicError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}
export const MUSIC_TRANSCRIBE_DEADLINE_MS = 120_000;
const STATUS_BY_CODE: Record<string, number> = { bad_request: 422, model_missing: 503, out_of_memory: 507, timeout: 504, transcript_unavailable: 500, worker_stopped: 500, failed: 500 };

export function musicRequirementsFileFor(platform = process.platform, arch = process.arch): string | null {
  if (platform === "darwin" && arch === "arm64") return darwinArm64Requirements;
  return null;
}
export function musicGenRoot(): string { return engineTagRoot(MUSIC_GEN_NAME, MUSIC_GEN_VERSION); }
/** A package the sync installs last-ish: proof the environment finished. */
export function musicGenProof(): string { return join(uvVenvPath(musicGenRoot()), "lib", "python3.12", "site-packages", "mlx_lm", "__init__.py"); }
export function musicWhisperRuntimeAvailable(): boolean { return musicGenEnvironmentReady() && existsSync(join(uvVenvPath(musicGenRoot()), "lib", "python3.12", "site-packages", "mlx_whisper", "__init__.py")); }
/** ACE-Step's `acestep` package sits at the root of the extracted source, and the root is the worker's PYTHONPATH. */
export function musicGenSourceInstalled(): boolean { return existsSync(join(musicGenRoot(), "acestep", "__init__.py")); }
export function musicGenEnvironmentReady(): boolean { return musicGenSourceInstalled() && uvEnvironmentReady({ name: MUSIC_GEN_NAME, version: MUSIC_GEN_VERSION, root: musicGenRoot(), proof: musicGenProof() }); }
function spec(): UvEnvironmentSpec { return { name: MUSIC_GEN_NAME, version: MUSIC_GEN_VERSION, root: musicGenRoot(), requirements: musicRequirementsFileFor(), proof: musicGenProof() }; }

/** The ffmpeg bundled with this environment (imageio-ffmpeg, the AAC encoder) or the one MUSIC_FFMPEG names. */
export function musicFfmpegPath(root = musicGenRoot()): string | null {
  const named = process.env.MUSIC_FFMPEG;
  if (named !== undefined) return named !== "" && existsSync(named) ? named : null;
  try {
    const dir = join(uvVenvPath(root), "lib", "python3.12", "site-packages", "imageio_ffmpeg", "binaries");
    const file = readdirSync(dir).find((name) => name.startsWith("ffmpeg"));
    return file ? join(dir, file) : null;
  } catch { return null; }
}

/** The pinned ACE-Step source, then the environment on top of it (first time only; a second caller joins the build). */
export async function ensureMusicGenEnvironment(onProgress: (phase: string) => void = () => {}, options: { signal?: AbortSignal } = {}): Promise<void> {
  if (!musicRequirementsFileFor()) throw new Error(`Music generation is not available on ${process.platform} ${process.arch} yet.`);
  const pin = installedEnginePin(MUSIC_GEN_NAME);
  if (!pin) throw new Error(`No pinned ACE-Step build for ${process.platform} ${process.arch}.`);
  if (!musicGenSourceInstalled() || !existsSync(join(musicGenRoot(), ".engine-ready"))) {
    onProgress("source");
    await ensureEngine(pin, () => {}, { signal: options.signal, activate: true });
  }
  await ensureUvEnvironment(spec(), onProgress, options);
}

/** The DiT folder the Boost quality loads (MUSIC-XL-01), beside `acestep-v15-turbo/` in the checkpoints folder. */
export const MUSIC_XL_DIT = "acestep-v15-xl-turbo-bf16";
/** The DiT each quality loads; a quality missing here uses the worker's default (the Standard model). */
/** The Max song model (MUSIC-MAX-01), XL SFT, beside the others in the checkpoints folder. */
export const MUSIC_SFT_DIT = "acestep-v15-xl-sft-bf16";
export const MUSIC_DIT: Partial<Record<MusicQuality, string>> = { detailed: MUSIC_XL_DIT, max: MUSIC_SFT_DIT };
export interface MusicModelPaths { modelDir: string; lm06Dir: string; /** The XL Turbo bf16 weights file and the folder holding its config and silence latent; both or neither. */ xl?: { weights: string; configDir: string }; /** The XL SFT weights file and config folder, and the 4B planning LM folder; all three or none (Max). */ sft?: { weights: string; configDir: string; lm4Dir: string }; }
/** The installed, verified weights folders (the shared pieces with the 1.7B LM, and the 0.6B LM), or null when either is missing. */
export function musicModelPaths(): MusicModelPaths | null {
  const model = getModel(STACK_MUSIC_MODEL_ID);
  const lm = getModel(STACK_MUSIC_LM_06_ID);
  if (!model?.modelPath || !model.verifiedAt || !existsSync(join(model.modelPath, "acestep-v15-turbo", "model.safetensors"))) return null;
  if (!lm?.modelPath || !lm.verifiedAt || !existsSync(join(lm.modelPath, "model.safetensors"))) return null;
  const xl = getModel(STACK_MUSIC_XL_ID);
  const xlConfig = getModel(STACK_MUSIC_XL_CONFIG_ID);
  const hasXl = !!xl?.modelPath && !!xl.verifiedAt && existsSync(xl.modelPath) && !!xlConfig?.modelPath && !!xlConfig.verifiedAt && existsSync(join(xlConfig.modelPath, "silence_latent.pt"));
  const sft = getModel(STACK_MUSIC_SFT_ID);
  const sftConfig = getModel(STACK_MUSIC_SFT_CONFIG_ID);
  const lm4 = getModel(STACK_MUSIC_LM_4B_ID);
  const hasSft = !!sft?.modelPath && !!sft.verifiedAt && existsSync(sft.modelPath) && !!sftConfig?.modelPath && !!sftConfig.verifiedAt && existsSync(join(sftConfig.modelPath, "silence_latent.pt"))
    && !!lm4?.modelPath && !!lm4.verifiedAt && existsSync(join(lm4.modelPath, "model.safetensors.index.json"));
  return {
    modelDir: model.modelPath, lm06Dir: lm.modelPath,
    ...(hasXl ? { xl: { weights: xl!.modelPath!, configDir: xlConfig!.modelPath! } } : {}),
    ...(hasSft ? { sft: { weights: sft!.modelPath!, configDir: sftConfig!.modelPath!, lm4Dir: lm4!.modelPath! } } : {}),
  };
}

/** The DiT folder a song of this quality loads: the quality's own when it is installed, else undefined (the worker's default Standard model). */
export function musicDitFor(quality: MusicQuality, paths: MusicModelPaths | null = musicModelPaths()): string | undefined {
  const dit = MUSIC_DIT[quality];
  if (dit === MUSIC_XL_DIT && !paths?.xl) return undefined;
  if (dit === MUSIC_SFT_DIT && !paths?.sft) return undefined;
  return dit;
}

/** The quality a song actually runs: Max without its three pieces installed runs as Boost (Boost without the XL model keeps its own fallback to the Standard song model). */
export function musicQualityFor(quality: MusicQuality, paths: MusicModelPaths | null = musicModelPaths()): MusicQuality {
  return quality === "max" && !paths?.sft ? "detailed" : quality;
}

/**
 * The checkpoints folder the worker is handed: the folder ACE-Step reads
 * (`acestep-v15-turbo/`, `acestep-5Hz-lm-1.7B/`, `acestep-5Hz-lm-0.6B/`,
 * `Qwen3-Embedding-0.6B/`, `vae/`), assembled from the two pinned model
 * folders by links, in the engine's own run folder. The DiT folder is a real
 * folder of links to the pinned files: ACE-Step copies its own pinned model
 * code (two .py files) into it before loading, and that must land here, never
 * in a pinned, verified folder. Rebuilt at every worker start (it is a few
 * links).
 */
export function assembleCheckpointDir(paths: MusicModelPaths, into: string): string {
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  for (const entry of readdirSync(paths.modelDir)) {
    if (entry === "acestep-v15-turbo") {
      mkdirSync(join(into, entry));
      for (const file of readdirSync(join(paths.modelDir, entry))) symlinkSync(join(paths.modelDir, entry, file), join(into, entry, file));
    } else symlinkSync(join(paths.modelDir, entry), join(into, entry));
  }
  symlinkSync(paths.lm06Dir, join(into, MUSIC_LM.quick));
  if (paths.xl) {
    mkdirSync(join(into, MUSIC_XL_DIT));
    symlinkSync(paths.xl.weights, join(into, MUSIC_XL_DIT, "model.safetensors"));
    for (const file of ["config.json", "silence_latent.pt"]) symlinkSync(join(paths.xl.configDir, file), join(into, MUSIC_XL_DIT, file));
  }
  if (paths.sft) {
    mkdirSync(join(into, MUSIC_SFT_DIT));
    symlinkSync(paths.sft.weights, join(into, MUSIC_SFT_DIT, "model.safetensors"));
    for (const file of ["config.json", "silence_latent.pt"]) symlinkSync(join(paths.sft.configDir, file), join(into, MUSIC_SFT_DIT, file));
    symlinkSync(paths.sft.lm4Dir, join(into, MUSIC_LM.max));
  }
  return into;
}

/** Where the worker's checkpoints folder is assembled. */
export function checkpointDirPath(): string { return join(musicGenRoot(), "run", "ckpt"); }

export interface Availability { available: boolean; code: string | null; reason: string | null; tier: string; }
/** Whether this computer's tier runs music at all. */
export function tierAvailability(tier = getGovernorStatus().tier, totalMemoryBytes = getGovernorStatus().totalMemoryBytes): Availability {
  if (!musicRequirementsFileFor()) return { available: false, code: "unsupported", reason: `Music generation is not available on ${process.platform} ${process.arch} yet.`, tier };
  if (!(MUSIC_TIERS as readonly string[]).includes(tier)) return { available: false, code: "not_available_on_this_computer", reason: `Music needs a computer with 64 GB of memory or more; this one has ${Math.round(totalMemoryBytes / 1_073_741_824)} GB.`, tier };
  return { available: true, code: null, reason: null, tier };
}
/** The tier's limits, or null when it runs no music. */
export function tierLimits(tier: string = getGovernorStatus().tier): { max_seconds: number; quality: MusicQuality[]; default_quality: MusicQuality } | null {
  if (!(MUSIC_TIERS as readonly string[]).includes(tier)) return null;
  const key = tier as (typeof MUSIC_TIERS)[number];
  return { max_seconds: MUSIC_MAX_SECONDS[key], quality: [...MUSIC_QUALITY[key].offered], default_quality: MUSIC_QUALITY[key].default };
}

/** Whether a song's peak can ever fit beside what is resident right now. A song that cannot is refused now with the numbers; one that only waits on another generator queues. */
export async function memoryVerdict(dit?: string, transcribe = false): Promise<{ ok: true } | { ok: false; kind?: "disk"; reason: string }> {
  const lowMemory = lowMemoryRefusal();
  if (lowMemory) return { ok: false, reason: lowMemory };
  const lowDisk = await lowDiskRefusal();
  if (lowDisk) return { ok: false, ...lowDisk };
  const disk = await diskAdmission(musicAdmissionBytes(undefined, dit, transcribe));
  if (!disk.ok) return { ok: false, kind: "disk", reason: disk.reason };
  const status = getGovernorStatus();
  const resident = status.loaded.filter((item) => item.kind === "resident").reduce((sum, item) => sum + item.peakBytes, 0);
  if (resident + musicAdmissionBytes(undefined, dit, transcribe) > status.capBytes) return { ok: false, reason: "Not enough free memory for music right now. Close other big jobs, or try again in a few minutes." };
  return { ok: true };
}

// ---- the worker protocol ----

export interface WorkerRequest {
  id: string; op?: "edit"; task: string; caption?: string; lyrics?: string; instrumental?: boolean; transcribe?: boolean; transcribe_instrumental?: boolean; whisper_dir?: string; duration_s?: number; bpm?: number; key?: string; language?: string; seed?: number;
  lm?: string; dit?: string; steps?: number; guidance?: number; source?: string; from_s?: number; to_s?: number; add_s?: number; at?: "start" | "end"; strength?: number;
  edit?: { op: "trim" | "fade" | "loudness"; from_s?: number; to_s?: number; seconds?: number; where?: "in" | "out" | "both"; lufs?: number };
  output: string; ckpt_dir: string; ffmpeg: string; cache_gb?: number; title?: string; lrc?: boolean; finish?: { lufs: number; true_peak_db: number };
  /** Which engine makes the song; set by the Stack (music/songEngine.ts), never by the caller. Absent means the base song engine. */
  engine?: "words";
  /** The words engine's plan, made by the Stack from the fields above (packs/yue2-3b-q8-gguf): the program and arguments to run, the folder that holds the request file, and the sound file it writes. */
  synth?: { argv: string[]; workdir: string; out: string };
}
export type WorkerEvent = { id: string | null; event: "stage"; stage: "load" | "plan" | "music" | "mix" | "save"; fraction?: number };
export interface WorkerReply { id: string | null; ok: boolean; code?: string; error?: string; duration_s?: number; seed?: number | null; task?: string; lrc?: string | null; transcript?: string; ms?: number; peak_bytes?: number; lufs?: number; true_peak_db?: number; }
export interface WorkerHandle { send(request: WorkerRequest, options: { onEvent: (event: WorkerEvent) => void; deadlineMs: number }): Promise<WorkerReply>; kill(graceMs?: number): void; exited: Promise<number>; /** ISOLATION-01: the process, for the gate that stops it while chat is working (absent on a scripted worker). */ pausable?: PausableWorker; }

export interface MusicRuntime { ckptDir: string; ffmpeg: string; whisperDir?: string; }
export interface MusicGenDeps {
  supported: () => boolean;
  ensureEnvironment: (onProgress: (phase: string) => void, signal?: AbortSignal) => Promise<void>;
  spawn: () => Promise<WorkerHandle>;
  /** Whether the weights are installed and verified. */
  installed: () => boolean;
  /** The checkpoints folder and the ffmpeg binary the worker is handed, made ready just before a request. */
  runtime: () => MusicRuntime;
}

export const defaultMusicGenDeps: MusicGenDeps = {
  supported: () => !!musicRequirementsFileFor(),
  ensureEnvironment: (onProgress, signal) => ensureMusicGenEnvironment(onProgress, { signal }),
  installed: () => musicModelPaths() !== null,
  runtime: () => {
    const paths = musicModelPaths();
    if (!paths) throw new MusicError("model_missing", "The music model is not installed yet. Install it from Home's Engines page, then try again.", 503);
    const ffmpeg = musicFfmpegPath();
    if (!ffmpeg) throw new MusicError("failed", "The music tools are not installed on this computer, so the song cannot be saved as a sound file. Install music from Home's Engines page.", 503);
    const whisper = getModel(STACK_MUSIC_WHISPER_ID);
    let whisperDir: string | undefined;
    try { if (whisper?.verifiedAt && whisper.modelPath && volumeReadyFor(whisper.modelPath) && Bun.file(join(whisper.modelPath, "weights.npz")).size > 0 && Bun.file(join(whisper.modelPath, "config.json")).size > 0) whisperDir = whisper.modelPath; } catch { /* missing model */ }
    return { ckptDir: checkpointDirPath(), ffmpeg, whisperDir };
  },
  spawn: async () => {
    const root = musicGenRoot();
    // Assembled once per worker start, never under a warm worker: ACE-Step writes its model code into this folder before it loads the model.
    const paths = musicModelPaths();
    if (!paths) throw new MusicError("model_missing", "The music model is not installed yet. Install it from Home's Engines page, then try again.", 503);
    assembleCheckpointDir(paths, checkpointDirPath());
    const script = join(root, "music_worker.py");
    writeFileSync(script, await Bun.file(workerScript).text());
    writeFileSync(join(root, "finish_audio.py"), await Bun.file(finishAudioModule).text());
    const cwd = join(root, "run");
    mkdirSync(cwd, { recursive: true });
    const tier = getGovernorStatus().tier as (typeof MUSIC_TIERS)[number];
    const env = managedEnv({
      PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: root, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1",
      TQDM_DISABLE: "1", TOKENIZERS_PARALLELISM: "false", ACESTEP_MLX_VAE_CHUNK: "256", MUSIC_MAX_SECONDS: String(MUSIC_MAX_SECONDS[tier] ?? MUSIC_MAX_SECONDS.p128),
    });
    delete env.HF_TOKEN; delete env.HUGGING_FACE_HUB_TOKEN;
    const child = Bun.spawn([process.env.MUSIC_GEN_PYTHON ?? uvVenvPython(root), "-s", script], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    return workerHandle(child);
  },
};

/** Wraps a spawned worker in the line protocol: one request at a time, stage events while it runs, one reply at the end. */
export function workerHandle(child: { pid?: number; stdin: { write(data: string): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }, ledger = "music-worker", options: { pauseTree?: boolean } = {}): WorkerHandle {
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const slot: { current: { id: string; onEvent: (event: WorkerEvent) => void; resolve: (reply: WorkerReply) => void } | null } = { current: null };
  // The worker writes a stage, a code and an exception type only to stderr; it is drained so a full pipe never stalls it, and never kept (rule 6a).
  void (async () => { for await (const _chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) { /* drained */ } })().catch(() => {});
  void (async () => {
    let buffer = "";
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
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
  const exited = child.exited.then((code) => {
    if (slot.current) slot.current.resolve({ id: slot.current.id, ok: false, code: "worker_stopped", error: "The music engine stopped before the song was finished. Try again." });
    return code;
  });
  const pausable = new PausableProcess(child.pid ?? null, child.exited, { tree: options.pauseTree === true });
  const tree = new TreeSnapshot(child.pid ?? -1); tree.refresh();
  const owned = registerOwned(ledger, tree);
  const stopTree = (graceMs: number) => pausable.killAfterResume(() => { const members = tree.refresh().length; void tree.stopAll(graceMs).then(() => { owned.finished(); const survivors = tree.survivors().length; if (members > 1) log(JSON.stringify({ event: "worker.tree_stopped", role: "music", members, survivors })); }); });
  return {
    exited,
    pausable,
    kill: (graceMs = 2_000) => stopTree(graceMs),
    send: async (request, options) => {
      await Promise.race([started, exited.then(() => {})]);
      return await new Promise<WorkerReply>((resolve) => {
        tree.refresh(); owned.refresh();
        const timer = pausable.deadline(options.deadlineMs, () => { stopTree(2_000); resolve({ id: request.id, ok: false, code: "timeout", error: "The song took too long and was stopped. Try a shorter song." }); });
        slot.current = { id: request.id, onEvent: options.onEvent, resolve: (reply) => { timer.clear(); slot.current = null; resolve(reply); } };
        child.stdin.write(`${JSON.stringify(request)}\n`); child.stdin.flush?.();
      });
    },
  };
}

// ---- the service ----

export type MusicState = "unsupported" | "off" | "not-installed" | "needs-setup" | "building" | "idle" | "running";

/** What a run asks the worker for: the request fields the route validated, and where the song goes. The service adds the id, the output path, the checkpoints folder and ffmpeg. */
export type MusicRunFields = Omit<WorkerRequest, "id" | "output" | "ckpt_dir" | "ffmpeg" | "cache_gb">;
export interface MusicRunInput { fields: MusicRunFields; outputDir: string; }
export interface MusicRunResult { duration_s: number; seed: number | null; task: string; lrc: string | null; transcript?: string; ms: number; peakBytes: number | null; lufs?: number; true_peak_db?: number; /** Set when an out-of-memory failure made the song shorter: the length asked for. */ steppedDownFrom?: number; }

export interface MusicRunOptions {
  signal?: AbortSignal; jobId: string;
  onStage?: (stage: string, fraction: number | null) => void;
}

/** The file name of a finished song inside its output folder. */
export const SONG_FILE = "song.m4a";

export class MusicGenService {
  private worker: WorkerHandle | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private building: string | null = null;
  private busy = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private lastSuccessAt: number | null = null;
  private deps: MusicGenDeps;
  /** The name this service's worker goes by in the resource ledger and the idle table; the song-with-words service has its own. */
  constructor(deps: MusicGenDeps = defaultMusicGenDeps, private readonly ledger = "music-worker") { this.deps = deps; }

  /** The suite swaps in a scripted worker; null puts the real one back. */
  useDeps(deps: MusicGenDeps | null): void { this.stopWorker(); this.chain = Promise.resolve(); this.deps = deps ?? defaultMusicGenDeps; }
  /** Whether the weights are installed and verified. */
  hasModels(): boolean { return this.deps.installed(); }

  /** The worker is alive (loaded) or building; for the role state and the status route. */
  get workerAlive(): boolean { return this.worker !== null; }
  get lastSuccess(): number | null { return this.lastSuccessAt; }

  status(): { state: MusicState; building: string | null; models: boolean; environment: boolean } {
    const availability = tierAvailability();
    const models = this.deps.installed();
    const state: MusicState = !this.deps.supported() ? "unsupported" : !availability.available ? "off" : !models ? "not-installed" : this.building ? "building" : this.busy > 0 ? "running" : this.worker ? "idle" : "needs-setup";
    return { state, building: this.building, models, environment: musicGenEnvironmentReady() };
  }

  /** Runs one song or edit, one at a time. The caller (the job runner) holds the governor admission for a song. Throws a MusicError that says what to do. */
  run(input: MusicRunInput, options: MusicRunOptions): Promise<MusicRunResult> {
    setIdleTtlSeconds(this.ledger, Math.ceil(idleMs() / 1000));
    const next = this.chain.then(() => this.executeWithStepDown(input, options), () => this.executeWithStepDown(input, options));
    this.chain = next.catch(() => {});
    return next;
  }

  /** R12f: a new song that runs out of memory is made again on a fresh worker one rung shorter (180, 90, 60, 30 s) instead of failing; at the shortest rung the failure stands. Edits and extends keep their length. */
  private async executeWithStepDown(input: MusicRunInput, options: MusicRunOptions): Promise<MusicRunResult> {
    const asked = input.fields.duration_s ?? MUSIC_DEFAULT_SECONDS;
    let current = input;
    for (;;) {
      try {
        const result = await this.execute(current, options);
        return current === input ? result : { ...result, steppedDownFrom: asked };
      } catch (error) {
        const next = error instanceof MusicError && error.code === "out_of_memory" && input.fields.task === "text2music" && !input.fields.op ? nextShorterSeconds(current.fields.duration_s ?? MUSIC_DEFAULT_SECONDS) : null;
        if (next === null || options.signal?.aborted) throw error;
        log(JSON.stringify({ event: "music.step_down", from: current.fields.duration_s ?? MUSIC_DEFAULT_SECONDS, to: next }));
        current = { ...input, fields: { ...input.fields, duration_s: next } };
      }
    }
  }

  private async ensureWorker(onStage: (stage: string, fraction: number | null) => void, signal?: AbortSignal): Promise<WorkerHandle> {
    if (this.worker) return this.worker;
    onStage("load", null);
    try {
      await this.deps.ensureEnvironment((phase) => { this.building = phase; onStage("load", null); }, signal);
    } catch (error) {
      if (signal?.aborted) throw new MusicError("cancelled", "Cancelled.", 499);
      throw new MusicError("setup_failed", `The music engine could not be set up: ${error instanceof Error ? error.message : String(error)}. Check this computer's internet connection and try again.`, 503);
    } finally { this.building = null; }
    try {
      const worker = await this.deps.spawn();
      this.worker = worker;
      void worker.exited.then(() => { if (this.worker === worker) this.stopWorker(); });
      return worker;
    } catch (error) {
      throw new MusicError("failed", `The music engine could not start: ${error instanceof Error ? error.message : String(error)}.`, 500);
    }
  }

  private stopWorker(graceMs = 5_000): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const worker = this.worker; this.worker = null;
    if (worker) void worker.exited.finally(() => forgetLoadedItem(this.ledger));
    else forgetLoadedItem(this.ledger);
    worker?.kill(graceMs);
  }

  /** Stops the worker now (shutdown, a cancel, or a test). */
  stop(): void { this.stopWorker(); }

  /** Stops the worker only when it is loaded and not working (the memory watchdog's way to give memory back); true when it stopped one. */
  stopIfIdle(): boolean {
    // No worker alive: nothing holds the memory, so the ledger entry goes at once.
    if (!this.worker) { forgetLoadedItem(this.ledger); return false; }
    if (!this.worker || this.busy > 0) return false;
    this.stopWorker();
    return true;
  }

  private async execute(input: MusicRunInput, options: MusicRunOptions): Promise<MusicRunResult> {
    const onStage = (stage: string, fraction: number | null) => options.onStage?.(stage, fraction);
    if (options.signal?.aborted) throw new MusicError("cancelled", "Cancelled.", 499);
    if (!this.deps.installed()) throw new MusicError("model_missing", "The music model is not installed yet. Install it from Home's Engines page, then try again.", 503);
    // A sung song is always transcribed when asked; an instrumental only when the caller also asks (a minor's song: any word heard in it withholds it).
    // The worker's own rule: no words and not a cover is an instrumental, flag or not.
    const isInstrumental = input.fields.instrumental === true || (!input.fields.lyrics && input.fields.task !== "cover");
    const listens = !!input.fields.transcribe && (!isInstrumental || input.fields.transcribe_instrumental === true);
    if (listens && !this.deps.runtime().whisperDir) {
      throw new MusicError("transcript_unavailable", "The song could not be checked. Make it again.", 500);
    }
    this.busy += 1;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    let lease: Lease | undefined;
    try {
      const worker = await this.ensureWorker(onStage, options.signal);
      lease = heavyGate.attach({ role: "music", jobId: options.jobId, worker: worker.pausable });
      mkdirSync(input.outputDir, { recursive: true, mode: 0o700 });
      const output = join(input.outputDir, SONG_FILE);
      const runtime = this.deps.runtime();
      const request: WorkerRequest = { ...input.fields, id: options.jobId, output, ckpt_dir: runtime.ckptDir, ffmpeg: runtime.ffmpeg, finish: SONG_FINISH, ...(listens && runtime.whisperDir ? { whisper_dir: runtime.whisperDir } : {}), cache_gb: CACHE_GB } as WorkerRequest;
      const aborted = new Promise<never>((_, reject) => {
        const stop = () => { this.stopWorker(2_000); reject(new MusicError("cancelled", "Cancelled.", 499)); };
        if (options.signal?.aborted) stop(); else options.signal?.addEventListener("abort", stop, { once: true });
      });
      const reply = await Promise.race([worker.send(request, { deadlineMs: deadlineMs() + (input.fields.transcribe ? MUSIC_TRANSCRIBE_DEADLINE_MS : 0), onEvent: (event) => { if (event.event === "stage") onStage(event.stage, event.fraction ?? null); } }), aborted]);
      if (!reply.ok) {
        // A worker that failed mid-song may hold a half-built graph; start the next song from a fresh process.
        if (reply.code === "out_of_memory" || reply.code === "timeout" || reply.code === "worker_stopped" || (input.fields.transcribe && reply.code === "transcript_unavailable")) this.stopWorker();
        if (reply.code === "transcript_unavailable") throw new MusicError("transcript_unavailable", "The song could not be checked. Make it again.", 500);
        throw new MusicError(reply.code ?? "failed", reply.error ?? "The song could not be made.", STATUS_BY_CODE[reply.code ?? "failed"] ?? 500);
      }
      if (!existsSync(output)) throw new MusicError("failed", "The music engine finished without a file. Try again.", 500);
      let transcript: string | undefined;
      if (input.fields.transcribe) {
        if (isInstrumental && !listens) transcript = "";
        else if (typeof reply.transcript === "string" && (reply.transcript.trim() || isInstrumental || !input.fields.lyrics)) transcript = reply.transcript.trim();
        if (transcript === undefined) {
          rmSync(output, { force: true });
          this.stopWorker();
          throw new MusicError("transcript_unavailable", "The song could not be checked. Make it again.", 500);
        }
      }
      this.lastSuccessAt = Date.now();
      return { duration_s: reply.duration_s ?? input.fields.duration_s ?? 0, seed: reply.seed ?? null, task: reply.task ?? input.fields.task, lrc: reply.lrc ?? null, ...(input.fields.transcribe ? { transcript } : {}), ms: reply.ms ?? 0, peakBytes: reply.peak_bytes ?? null, ...(reply.lufs !== undefined ? { lufs: reply.lufs } : {}), ...(reply.true_peak_db !== undefined ? { true_peak_db: reply.true_peak_db } : {}) };
    } finally {
      this.busy -= 1;
      lease?.detach();
      if (options.signal?.aborted) rmSync(input.outputDir, { recursive: true, force: true });
      if (this.worker && this.busy === 0) this.idleTimer = setTimeout(() => { log("music worker stopped after being idle"); this.stopWorker(); }, idleMs());
    }
  }
}

export const musicGen = new MusicGenService();
setWarmWorkerUnload("music-worker", () => musicGen.stopIfIdle());

/** The role's state for /stack/v1/roles, derived and never stored. */
export function musicRoleState(service: MusicGenService = musicGen, now = Date.now()): RoleStateRecord {
  const since = new Date(now).toISOString();
  const status = service.status();
  if (status.state === "unsupported" || status.state === "off") return { state: "notInstalled", since, reason: tierAvailability().reason };
  if (status.state === "not-installed") return { state: "notInstalled", since };
  if (!service.workerAlive) return { state: "installed", since };
  const last = service.lastSuccess;
  if (last !== null && now - last <= READY_TTL_MS) return { state: "ready", since, checkedAt: new Date(last).toISOString() };
  return { state: "loaded", since };
}
