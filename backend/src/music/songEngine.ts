// YUE2-STACK-01 (owner decision 2026-12-04; Home docs/design/music-engine-yue2-2026-12-04.md): the song-with-words engine and the choice
// between it and the base song engine, behind the one `/v1/audio/music` text2music task. Callers never name an engine; the Stack picks:
//
//   a new song with words, up to 180 s, YuE2 installed  ->  YuE2-3B (Q8_0 GGUF) on yue2.cpp, music/yue2_worker.py
//   everything else (instrumental, cover, repaint, extend, edit, longer songs, YuE2 not installed)  ->  the base song engine, music/musicGen.ts
//
// It runs in its own small environment, song-gen (mlx-whisper for the sung-word check, numpy, ffmpeg, CMake; no torch), with its own worker, which makes
// one song and exits, so the model's memory goes back the moment the song is saved. The song itself is made by yue2.cpp's `yue-synth`, built once from pinned
// source inside the environment's folder (packs/yue2-3b-q8-gguf/yue2cpp*.ts holds the pins, the caption hint for heavy genres and the arguments; model-specific
// code stays in that pack). The same job queue, governor admission, result store and sound file as every other song.
import { volumeReadyFor } from "@/lib/volumeGuard";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { getModel } from "@/lib/modelStore";
import { STACK_MUSIC_WHISPER_ID, STACK_MUSIC_YUE2_ID } from "@/lib/modelCatalog";
import { lowMemoryRefusal } from "@/lib/memoryState";
import { fitSeconds } from "@/music/memoryFit";
import { lowDiskRefusal, diskAdmission } from "@/lib/diskState";
import { getGovernorStatus, setWarmWorkerUnload } from "@/lib/governor";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, managedEnv, uvEnvironmentReady, uvVenvPath, uvVenvPython, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import { YUE2CPP_MAX_SECONDS, YUE2CPP_MEMORY_TABLE, YUE2CPP_MODEL_FILES, synthArgv, synthRequest } from "@/packs/yue2-3b-q8-gguf/yue2cpp";
import { ensureYue2cppBuilt, yue2cppPaths, yue2cppReady } from "@/packs/yue2-3b-q8-gguf/yue2cppBuild";
import { readdirSync } from "@/lib/fs";
import {
  MusicError, MusicGenService, SONG_FINISH, musicGen, musicRoleState, workerHandle,
  type MusicGenDeps, type MusicRunFields, type MusicState, type WorkerHandle,
} from "./musicGen";
import { READY_TTL_MS, type RoleStateRecord } from "@/roles";
import workerScript from "./yue2_worker.py" with { type: "file" };
import finishAudioModule from "./finish_audio.py" with { type: "file" };
import darwinArm64Requirements from "./song-gen.darwin-arm64.requirements.txt" with { type: "file" };
import { joinSegments, planSegments, type SeamReport } from "./songJoin";

// ---- the environment: its own small Python 3.12 environment (MLX, numpy, tiktoken, mlx-whisper, the ffmpeg binary), no torch ----
export const SONG_GEN_NAME = "song-gen";
export const SONG_GEN_VERSION = "1.1.0";
export function songRequirementsFileFor(platform = process.platform, arch = process.arch): string | null { return platform === "darwin" && arch === "arm64" ? darwinArm64Requirements : null; }
export function songGenRoot(): string { return engineTagRoot(SONG_GEN_NAME, SONG_GEN_VERSION); }
export function songGenProof(): string { return join(uvVenvPath(songGenRoot()), "lib", "python3.12", "site-packages", "mlx_whisper", "__init__.py"); }
/** The environment is ready when its packages are in and yue-synth is built from the pinned sources. */
export function songGenEnvironmentReady(): boolean { return uvEnvironmentReady({ name: SONG_GEN_NAME, version: SONG_GEN_VERSION, root: songGenRoot(), proof: songGenProof() }) && yue2cppReady(songGenRoot()); }
/** CMake from the environment's pinned wheel: the build tool for yue2.cpp. */
export function songCmakePath(root = songGenRoot()): string { return join(uvVenvPath(root), "bin", "cmake"); }
/** The built tool, or null before the first build. */
export function songSynthPath(root = songGenRoot()): string | null { return yue2cppReady(root) ? yue2cppPaths(root).synth : null; }
const songSpec = (): UvEnvironmentSpec => ({ name: SONG_GEN_NAME, version: SONG_GEN_VERSION, root: songGenRoot(), requirements: songRequirementsFileFor(), noDeps: true, proof: songGenProof() });
export async function ensureSongGenEnvironment(onProgress: (phase: string) => void = () => {}, options: { signal?: AbortSignal } = {}): Promise<void> {
  if (!songRequirementsFileFor()) throw new Error(`Songs with words are not available on ${process.platform} ${process.arch} yet.`);
  await ensureUvEnvironment(songSpec(), onProgress, options);
  await ensureYue2cppBuilt(songGenRoot(), songCmakePath(), onProgress, options.signal);
}
/** The ffmpeg bundled with this environment (imageio-ffmpeg, the AAC encoder) or the one MUSIC_FFMPEG names. */
export function songFfmpegPath(root = songGenRoot()): string | null {
  const named = process.env.MUSIC_FFMPEG;
  if (named !== undefined) return named !== "" && existsSync(named) ? named : null;
  try {
    const dir = join(uvVenvPath(root), "lib", "python3.12", "site-packages", "imageio_ffmpeg", "binaries");
    const file = readdirSync(dir).find((name) => name.startsWith("ffmpeg"));
    return file ? join(dir, file) : null;
  } catch { return null; }
}

/** R12e-b: a song longer than the ceiling, made in overlapping segments (songJoin.planSegments) and joined with an equal-power crossfade; every seam is checked.
 * Each segment after the first is handed the last `overlap` seconds of the one before as audio to continue from. An engine that cannot continue refuses, in one plain sentence. */
export async function makeLongSong(totalSeconds: number, options: { ceiling: number; overlap: number; sampleRate: number; canContinue: boolean; run: (segment: { index: number; start_s: number; seconds: number; tail: Float32Array | null }) => Promise<Float32Array> }): Promise<{ samples: Float32Array; seams: SeamReport[] }> {
  const plan = planSegments(totalSeconds, options.ceiling, options.overlap);
  if (plan.segments.length > 1 && !options.canContinue) throw new Error("This song is longer than the song engine makes in one piece and the engine cannot continue a song yet. Ask for a shorter song.");
  const parts: Float32Array[] = [];
  for (const [index, segment] of plan.segments.entries()) {
    const previous = parts[index - 1];
    const tailLength = Math.round(options.overlap * options.sampleRate);
    parts.push(await options.run({ index, start_s: segment.start_s, seconds: segment.seconds, tail: previous ? previous.slice(Math.max(0, previous.length - tailLength)) : null }));
  }
  return joinSegments(parts, options.sampleRate, options.overlap);
}

/** The ledger name of this engine's worker in the governor and the owned-process table. */
export const YUE2_LEDGER = "music-song-worker";
/** The longest song this engine is asked for: 4500 codec frames of 40 ms. */
export const YUE2_MAX_SECONDS = YUE2CPP_MAX_SECONDS;
/** R12e-b: whether the song tool can continue a song from the end of audio it is given. It cannot today: the tool reads a style, lyrics, a length and a seed (`synthRequest`) and has
 * no field for earlier audio, so independent segments would be separate songs, not one song. Set true only when the tool gains that field; `makeLongSong` is already wired for it. */
export const YUE2_CAN_CONTINUE = false;
/** What a song holds from the first byte loaded to the last sample saved, and what the governor is asked to admit. yue2.cpp has no memory-limit setting; its footprint is the model (about 4.4 GB for Q8_0 and the VAE) plus the KV cache and the working graphs, measured under the governor on the Studio 2026-12-04 (see the proof in docs/integrations.md). */
export const YUE2_PEAK_BYTES = 10_000_000_000;
/** The sung-word check (Whisper) runs after the model is gone from memory, so it adds nothing to the peak. */
export const YUE2_ENGINE = "words" as const;

export type SongEngine = "base" | typeof YUE2_ENGINE;

/** The folder the worker is handed: the installed, verified YuE2 model folder (the Q8_0 backbone and the F32 VAE), or null. */
export function yue2ModelDir(): string | null {
  const model = getModel(STACK_MUSIC_YUE2_ID);
  if (!model?.modelPath || !model.verifiedAt || !volumeReadyFor(model.modelPath)) return null;
  return Object.values(YUE2CPP_MODEL_FILES).every((file) => existsSync(join(model.modelPath!, file))) ? model.modelPath : null;
}
export function yue2Installed(): boolean { return yue2ModelDir() !== null; }

/** Which engine makes this request. Pure: the facts are passed in so a test can name each case. */
export function chooseSongEngine(fields: Pick<MusicRunFields, "task" | "lyrics" | "instrumental" | "duration_s" | "op">, yueInstalled: boolean = yue2Installed(), canContinue: boolean = YUE2_CAN_CONTINUE): SongEngine {
  if (!yueInstalled) return "base";
  if (fields.op === "edit" || fields.task !== "text2music") return "base";
  if (fields.instrumental === true || !(fields.lyrics ?? "").trim()) return "base";
  if ((fields.duration_s ?? 60) > YUE2_MAX_SECONDS && !canContinue) return "base";
  return YUE2_ENGINE;
}

export function yue2AdmissionBytes(): number { return YUE2_PEAK_BYTES; }
/** The admission one song asks the governor for, by engine. `warm` only matters for the base song engine (its worker keeps its models between songs). */
export function songAdmissionBytes(engine: SongEngine | undefined, ace: () => number): number { return engine === YUE2_ENGINE ? yue2AdmissionBytes() : ace(); }

/** Whether a YuE2 song can ever fit beside what is resident right now (the same refusals and sentences as an the base song engine song). */
export async function yue2MemoryVerdict(): Promise<{ ok: true } | { ok: false; kind?: "disk"; reason: string }> {
  const lowMemory = lowMemoryRefusal();
  if (lowMemory) return { ok: false, reason: lowMemory };
  const lowDisk = await lowDiskRefusal();
  if (lowDisk) return { ok: false, ...lowDisk };
  const disk = await diskAdmission(YUE2_PEAK_BYTES);
  if (!disk.ok) return { ok: false, kind: "disk", reason: disk.reason };
  const status = getGovernorStatus();
  const resident = status.loaded.filter((item) => item.kind === "resident").reduce((sum, item) => sum + item.peakBytes, 0);
  if (resident + YUE2_PEAK_BYTES > status.capBytes) return { ok: false, reason: "Not enough free memory for music right now. Close other big jobs, or try again in a few minutes." };
  return { ok: true };
}

export const yue2Deps: MusicGenDeps = {
  supported: () => !!songRequirementsFileFor(),
  ensureEnvironment: (onProgress, signal) => ensureSongGenEnvironment(onProgress, { signal }),
  installed: () => yue2Installed(),
  runtime: () => {
    const dir = yue2ModelDir();
    if (!dir) throw new MusicError("model_missing", "The song model is not installed yet. Install it from Home's Engines page, then try again.", 503);
    if (!songSynthPath()) throw new MusicError("model_missing", "The song engine is not built on this computer yet. Install the song maker from Home's Engines page, then try again.", 503);
    const ffmpeg = songFfmpegPath();
    if (!ffmpeg) throw new MusicError("failed", "The music tools are not installed on this computer, so the song cannot be saved as a sound file. Install music from Home's Engines page.", 503);
    const whisper = getModel(STACK_MUSIC_WHISPER_ID);
    let whisperDir: string | undefined;
    try { if (whisper?.verifiedAt && whisper.modelPath && volumeReadyFor(whisper.modelPath) && Bun.file(join(whisper.modelPath, "weights.npz")).size > 0 && Bun.file(join(whisper.modelPath, "config.json")).size > 0) whisperDir = whisper.modelPath; } catch { /* missing model */ }
    return { ckptDir: dir, ffmpeg, whisperDir };
  },
  spawn: async () => {
    const root = songGenRoot();
    const synth = songSynthPath(root);
    if (!synth) throw new MusicError("model_missing", "The song engine is not built on this computer yet. Install the song maker from Home's Engines page, then try again.", 503);
    const script = join(root, "yue2_worker.py");
    mkdirSync(join(root, "run"), { recursive: true });
    writeFileSync(script, await Bun.file(workerScript).text());
    writeFileSync(join(root, "finish_audio.py"), await Bun.file(finishAudioModule).text());
    const env = managedEnv({
      PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1",
      TQDM_DISABLE: "1", TOKENIZERS_PARALLELISM: "false",
    });
    delete env.HF_TOKEN; delete env.HUGGING_FACE_HUB_TOKEN;
    const python = process.env.YUE2_PYTHON ?? process.env.MUSIC_GEN_PYTHON ?? uvVenvPython(root);
    const child = Bun.spawn([python, "-s", script], { cwd: join(root, "run"), stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    // The tool is the worker's child, so a pause for chat (heavyGate) must reach the whole tree, not only the Python process.
    return plannedWorker(workerHandle(child, YUE2_LEDGER, { pauseTree: true }), synth, join(root, "run"));
  },
};

/** R12f: the length a song is made at, stepped down from the one asked when the measured peak of that length does not fit beside what else is resident now. Without a measured table (or room), the length asked. */
export function fitDuration(asked: number | undefined, table = YUE2CPP_MEMORY_TABLE): number | undefined {
  if (asked === undefined) return undefined;
  const status = getGovernorStatus();
  const others = status.loaded.filter((item) => item.kind === "resident" && item.id !== YUE2_LEDGER).reduce((sum, item) => sum + item.peakBytes, 0);
  return fitSeconds(asked, status.capBytes - others, table).seconds;
}

/** Wraps the worker handle so each song carries its plan: the request file (the words of the song, in a private folder that the worker removes the moment the song is
 * saved or has failed), the arguments for the tool and the sound file it writes. The plan is made here, from the pack (packs/yue2-3b-q8-gguf/yue2cpp.ts). */
export function plannedWorker(inner: WorkerHandle, synth: string, runDir: string): WorkerHandle {
  return {
    ...inner,
    send: async (request, options) => {
      mkdirSync(runDir, { recursive: true });
      const workdir = mkdtempSync(join(runDir, "song-"));
      try {
        let fields: ReturnType<typeof synthRequest>;
        try { fields = synthRequest({ ...request, duration_s: fitDuration(request.duration_s) }); } catch (error) { return { id: request.id, ok: false, code: "bad_request", error: (error as Error).message }; }
        const requestFile = join(workdir, "request.json");
        const out = join(workdir, "song.wav");
        writeFileSync(requestFile, JSON.stringify(fields), { mode: 0o600 });
        const reply = await inner.send({ ...request, finish: SONG_FINISH, seed: fields.seed, synth: { argv: synthArgv({ synth, modelsDir: request.ckpt_dir, request: requestFile, out }), workdir, out } }, options);
        return { ...reply, seed: reply.seed ?? fields.seed };
      } finally { rmSync(workdir, { recursive: true, force: true }); }
    },
  };
}

/** The song-with-words service: one worker per song, the same run/queue/lease behaviour as the the base song engine service. */
export const yueSong = new MusicGenService(yue2Deps, YUE2_LEDGER);
setWarmWorkerUnload(YUE2_LEDGER, () => yueSong.stopIfIdle());

// ---- the music role as a whole: either engine being installed makes music available ----
const STATE_RANK: Record<MusicState, number> = { running: 6, building: 5, idle: 4, "needs-setup": 3, "not-installed": 2, off: 1, unsupported: 0 };
/** The service status the music routes show: the base engine's, unless the words engine is installed and further along (a computer that installed only the song model still has music). */
export function musicStatusAll(): ReturnType<MusicGenService["status"]> {
  const base = musicGen.status();
  if (!yueSong.hasModels()) return base;
  const song = yueSong.status();
  const best = STATE_RANK[song.state] > STATE_RANK[base.state] ? song : base;
  // A worker that unloaded after a good song is idle and ready, not "needs setup".
  const state = best.state === "needs-setup" && recentSuccess(musicGen, yueSong) ? "idle" : best.state;
  return { ...best, state, models: base.models || song.models };
}
const recentSuccess = (...services: MusicGenService[]): boolean => services.some((service) => service.hasModels() && service.lastSuccess !== null && Date.now() - service.lastSuccess <= READY_TTL_MS);
const ROLE_RANK: Record<string, number> = { ready: 3, loaded: 2, installed: 1, notInstalled: 0 };
/** The music role's state for /stack/v1/roles: the better of the two engines'. */
export function musicRoleStateAll(now = Date.now()): RoleStateRecord {
  const base = musicRoleState(musicGen, now);
  if (!yueSong.hasModels()) return base;
  const song = musicRoleState(yueSong, now);
  const last = [musicGen, yueSong].filter((service) => service.hasModels()).map((service) => service.lastSuccess).filter((at): at is number => at !== null && now - at <= READY_TTL_MS).sort((a, b) => b - a)[0];
  if (last !== undefined) return { state: "ready", since: base.since, checkedAt: new Date(last).toISOString() };
  return (ROLE_RANK[song.state] ?? 0) > (ROLE_RANK[base.state] ?? 0) ? song : base;
}
export const songWorkerAlive = (): boolean => musicGen.workerAlive || yueSong.workerAlive;
