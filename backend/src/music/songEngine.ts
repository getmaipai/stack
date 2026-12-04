// YUE2-STACK-01 (owner decision 2026-12-04; Home docs/design/music-engine-yue2-2026-12-04.md): the song-with-words engine and the choice
// between it and the base song engine, behind the one `/v1/audio/music` text2music task. Callers never name an engine; the Stack picks:
//
//   a new song with words, up to 180 s, YuE2 installed  ->  YuE2-3B (8-bit MLX port), music/yue2_worker.py
//   everything else (instrumental, cover, repaint, extend, edit, longer songs, YuE2 not installed)  ->  the base song engine, music/musicGen.ts
//
// It runs in its own small environment, song-gen (MLX, numpy, tiktoken, mlx-whisper, ffmpeg; no torch), with its own worker, which makes one song and exits, so the
// model's memory goes back the moment the song is saved. MLX is limited to 36 GB inside the worker (an uncapped song peaked at 61 GB on
// the Studio, 2026-12-04). The same job queue, governor admission, result store and sound file as every other song.
import { volumeReadyFor } from "@/lib/volumeGuard";
import { existsSync, mkdirSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { getModel } from "@/lib/modelStore";
import { STACK_MUSIC_WHISPER_ID, STACK_MUSIC_YUE2_ID } from "@/lib/modelCatalog";
import { lowMemoryRefusal } from "@/lib/memoryState";
import { lowDiskRefusal, diskAdmission } from "@/lib/diskState";
import { getGovernorStatus, setWarmWorkerUnload } from "@/lib/governor";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, managedEnv, uvEnvironmentReady, uvVenvPath, uvVenvPython, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import { readdirSync } from "@/lib/fs";
import {
  MusicError, MusicGenService, musicGen, musicRoleState, workerHandle,
  type MusicGenDeps, type MusicRunFields, type MusicState,
} from "./musicGen";
import type { RoleStateRecord } from "@/roles";
import workerScript from "./yue2_worker.py" with { type: "file" };
import darwinArm64Requirements from "./song-gen.darwin-arm64.requirements.txt" with { type: "file" };

// ---- the environment: its own small Python 3.12 environment (MLX, numpy, tiktoken, mlx-whisper, the ffmpeg binary), no torch ----
export const SONG_GEN_NAME = "song-gen";
export const SONG_GEN_VERSION = "1.0.0";
export function songRequirementsFileFor(platform = process.platform, arch = process.arch): string | null { return platform === "darwin" && arch === "arm64" ? darwinArm64Requirements : null; }
export function songGenRoot(): string { return engineTagRoot(SONG_GEN_NAME, SONG_GEN_VERSION); }
export function songGenProof(): string { return join(uvVenvPath(songGenRoot()), "lib", "python3.12", "site-packages", "mlx_whisper", "__init__.py"); }
export function songGenEnvironmentReady(): boolean { return uvEnvironmentReady({ name: SONG_GEN_NAME, version: SONG_GEN_VERSION, root: songGenRoot(), proof: songGenProof() }); }
const songSpec = (): UvEnvironmentSpec => ({ name: SONG_GEN_NAME, version: SONG_GEN_VERSION, root: songGenRoot(), requirements: songRequirementsFileFor(), noDeps: true, proof: songGenProof() });
export async function ensureSongGenEnvironment(onProgress: (phase: string) => void = () => {}, options: { signal?: AbortSignal } = {}): Promise<void> {
  if (!songRequirementsFileFor()) throw new Error(`Songs with words are not available on ${process.platform} ${process.arch} yet.`);
  await ensureUvEnvironment(songSpec(), onProgress, options);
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

/** The ledger name of this engine's worker in the governor and the owned-process table. */
export const YUE2_LEDGER = "music-song-worker";
/** The longest song this engine is asked for: 4500 codec frames of 40 ms. */
export const YUE2_MAX_SECONDS = 180;
/** MLX's memory limit inside the worker, in GB (not a setting: the cap is what keeps one song from taking the whole computer). */
export const YUE2_MEMORY_LIMIT_GB = 36;
/** What a song holds from the first byte loaded to the last sample saved: the measured process footprint was 11.5 to 12.2 GB for 30 to 180 s
 * songs under the 36 GB cap on the Studio (2026-12-04, MLX peak 9.4 to 10.6 GB), with headroom for the long-song cache. */
export const YUE2_PEAK_BYTES = 16_000_000_000;
/** The sung-word check (Whisper) runs after the model is gone from memory, so it adds nothing to the peak. */
export const YUE2_ENGINE = "words" as const;

export type SongEngine = "base" | typeof YUE2_ENGINE;

/** The folder the worker is handed: the installed, verified YuE2 model folder (the port's source files and the `8bit/` package), or null. */
export function yue2ModelDir(): string | null {
  const model = getModel(STACK_MUSIC_YUE2_ID);
  if (!model?.modelPath || !model.verifiedAt || !volumeReadyFor(model.modelPath)) return null;
  return existsSync(join(model.modelPath, "8bit", "model.safetensors")) && existsSync(join(model.modelPath, "generate.py")) ? model.modelPath : null;
}
export function yue2Installed(): boolean { return yue2ModelDir() !== null; }

/** Which engine makes this request. Pure: the facts are passed in so a test can name each case. */
export function chooseSongEngine(fields: Pick<MusicRunFields, "task" | "lyrics" | "instrumental" | "duration_s" | "op">, yueInstalled: boolean = yue2Installed()): SongEngine {
  if (!yueInstalled) return "base";
  if (fields.op === "edit" || fields.task !== "text2music") return "base";
  if (fields.instrumental === true || !(fields.lyrics ?? "").trim()) return "base";
  if ((fields.duration_s ?? 60) > YUE2_MAX_SECONDS) return "base";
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
    const ffmpeg = songFfmpegPath();
    if (!ffmpeg) throw new MusicError("failed", "The music tools are not installed on this computer, so the song cannot be saved as a sound file. Install music from Home's Engines page.", 503);
    const whisper = getModel(STACK_MUSIC_WHISPER_ID);
    let whisperDir: string | undefined;
    try { if (whisper?.verifiedAt && whisper.modelPath && volumeReadyFor(whisper.modelPath) && Bun.file(join(whisper.modelPath, "weights.npz")).size > 0 && Bun.file(join(whisper.modelPath, "config.json")).size > 0) whisperDir = whisper.modelPath; } catch { /* missing model */ }
    return { ckptDir: dir, ffmpeg, whisperDir };
  },
  spawn: async () => {
    const root = songGenRoot();
    const script = join(root, "yue2_worker.py");
    mkdirSync(join(root, "run"), { recursive: true });
    writeFileSync(script, await Bun.file(workerScript).text());
    const env = managedEnv({
      PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", HF_HUB_DISABLE_PROGRESS_BARS: "1",
      TQDM_DISABLE: "1", TOKENIZERS_PARALLELISM: "false", YUE2_MEMORY_LIMIT_GB: String(YUE2_MEMORY_LIMIT_GB), YUE2_CACHE_LIMIT_GB: "2",
    });
    delete env.HF_TOKEN; delete env.HUGGING_FACE_HUB_TOKEN;
    const python = process.env.YUE2_PYTHON ?? process.env.MUSIC_GEN_PYTHON ?? uvVenvPython(root);
    const child = Bun.spawn([python, "-s", script], { cwd: join(root, "run"), stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    return workerHandle(child, YUE2_LEDGER);
  },
};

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
  return { ...best, models: base.models || song.models };
}
const ROLE_RANK: Record<string, number> = { ready: 3, loaded: 2, installed: 1, notInstalled: 0 };
/** The music role's state for /stack/v1/roles: the better of the two engines'. */
export function musicRoleStateAll(now = Date.now()): RoleStateRecord {
  const base = musicRoleState(musicGen, now);
  if (!yueSong.hasModels()) return base;
  const song = musicRoleState(yueSong, now);
  return (ROLE_RANK[song.state] ?? 0) > (ROLE_RANK[base.state] ?? 0) ? song : base;
}
export const songWorkerAlive = (): boolean => musicGen.workerAlive || yueSong.workerAlive;
