// TALKINGHEAD-01: the Stack's talking-head service. It turns one portrait and one line of 16 kHz speech into a short H.264 clip of that portrait
// speaking it. It is addressed by role (a talking head, made from a picture and a voice line); the model, the program and the pinned files are in
// `packs/talkinghead-f16/`, and this file names none of them.
//
// A request makes one short-lived engine process: nothing stays loaded, so nothing holds memory between requests (a run costs about ten seconds
// of load and render for a four second line; the job's generator admission holds the memory while it lives). The picture, the speech and the
// frames sit in a private folder for the length of the run and are removed at the end, whether it finished, failed or was cancelled. Results wait
// ten minutes in memory (newest six) for Home to fetch, are never written to disk and are never logged. No connection is opened here.
//
// Safety posture: the engine acts on the pixels it is handed and decides nothing about who is in them. Age and photo consent are Home's; the
// route refuses a request that does not carry them, in a fixed order, before this service is reached (routes/talkingHead.ts, `talkingHeadGate`).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { log } from "@/lib/log";
import { getJob } from "@/lib/jobs";
import { dataDir } from "@/lib/paths";
import { engineTagRoot } from "@/lib/store/layout";
import { defaultToolbox } from "@/media/tools";
import { imageDimensions } from "@/media/maskStill";
import { songCmakePath } from "@/music/songEngine";
import {
  TALKINGHEAD_DEADLINE_MS, TALKINGHEAD_FPS, TALKINGHEAD_LIMITS, checkAudio, checkImage, classifyFailure, parseOutputFormat, parsePeakFootprint, readWav, talkingHeadArgv,
} from "@/packs/talkinghead-f16/talkinghead";
import { ensureTalkingHeadInstalled, talkingHeadPaths, talkingHeadReady } from "@/packs/talkinghead-f16/talkingheadInstall";
import { managedEnv } from "@/lib/uvEnvironment";
import { registerOwned } from "@/lib/ownedProcesses";
import { TreeSnapshot } from "@/lib/processTree";

export const TALKING_HEAD_NAME = "talkinghead";
export const TALKING_HEAD_VERSION = "1.0.0";
const RESULT_KEEP = 6;
const RESULT_TTL_MS = 10 * 60_000;

export class TalkingHeadError extends Error {
  constructor(readonly code: string, message: string, readonly status: number = 500) { super(message); }
}

export interface TalkingHeadInput { image: Uint8Array; audio: Uint8Array; seed?: number | undefined; headMotion?: number | undefined; withAudio: boolean }
export interface TalkingHeadResult {
  mp4: Uint8Array; width: number; height: number; fps: number; frames: number; seconds: number; seed: number | null;
  /** The engine does not report where it found the face, so this is always null today; kept so a later engine can fill it without a new field. */
  faceBox: { x: number; y: number; w: number; h: number } | null;
  /** Wall time of the whole request, milliseconds, and the engine's peak memory footprint when the platform reports it. */
  ms: number; peakBytes: number | null; hasAudio: boolean;
}
export type TalkingHeadState = "unsupported" | "needs-setup" | "building" | "idle" | "running";

export interface EngineRun { code: number; stdout: string; stderr: string }
export interface TalkingHeadDeps {
  supported: () => boolean;
  ready: () => boolean;
  /** Installs the pinned files and builds the program on first use. */
  ensureInstalled: (onStatus: (status: string) => void, signal?: AbortSignal) => Promise<void>;
  program: () => string;
  weights: () => string;
  /** Runs the engine process in `cwd`; resolves with its exit code and text, or rejects when cancelled. Calls `onLine` for each line of its log. */
  runEngine: (argv: string[], cwd: string, env: Record<string, string>, signal: AbortSignal | undefined, onLine: (line: string) => void) => Promise<EngineRun>;
  /** Encodes the raw RGB frames in `dir` (and the speech file, when asked) into an mp4 and returns its bytes. */
  encode: (job: { dir: string; frames: string[]; width: number; height: number; fps: number; audio: string | null; out: string }, signal: AbortSignal | undefined) => Promise<Uint8Array>;
  tmpDir: () => string;
}

export function talkingHeadRoot(): string { return engineTagRoot(TALKING_HEAD_NAME, TALKING_HEAD_VERSION); }
export function talkingHeadTmpDir(): string { return join(dataDir, "tmp", "talkinghead"); }

/** The ffmpeg arguments that turn raw RGB frames into a clip every player opens (H.264, yuv420p, moov box first), with the speech muxed in when given. */
export function encodeArgv(ffmpeg: string, job: { width: number; height: number; fps: number; audio: string | null; out: string }): string[] {
  return [
    ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${job.width}x${job.height}`, "-framerate", String(job.fps), "-i", "pipe:0",
    ...(job.audio ? ["-i", job.audio] : []),
    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    ...(job.audio ? ["-c:a", "aac", "-b:a", "128k", "-shortest"] : ["-an"]),
    job.out,
  ];
}

/** Runs the engine. It is started behind `/usr/bin/time`, so a cancel or the deadline must stop the whole tree (time, the engine and anything it started), not only the pid we hold:
 * ask with TERM, then force with KILL, and wait for it to finish before the caller removes the run's folder. */
export async function spawnEngine(argv: string[], cwd: string, env: Record<string, string>, signal: AbortSignal | undefined, onLine: (line: string) => void, deadlineMs: number = TALKINGHEAD_DEADLINE_MS): Promise<EngineRun> {
  const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", env });
  const owned = registerOwned("talkinghead", child.pid ?? -1);
  const tree = new TreeSnapshot(child.pid ?? -1);
  const watch = setInterval(() => { try { tree.refresh(); } catch { /* the table could not be read this time */ } }, 500);
  let killing: Promise<void> | null = null;
  let timedOut = false;
  const abort = () => { killing ??= (async () => { try { await tree.stopAll(2_000); } catch { /* it already ended */ } try { child.kill("SIGKILL"); } catch { /* it already ended */ } })(); };
  signal?.addEventListener("abort", abort, { once: true });
  const deadline = setTimeout(() => { timedOut = true; abort(); }, deadlineMs);
  try {
    const readLines = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      let all = ""; let pending = "";
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        const text = decoder.decode(chunk, { stream: true });
        all += text; pending += text;
        let at: number;
        while ((at = pending.indexOf("\n")) >= 0) { onLine(pending.slice(0, at)); pending = pending.slice(at + 1); }
      }
      return all;
    };
    const [code, stdout, stderr] = await Promise.all([child.exited, readLines(child.stdout), new Response(child.stderr).text()]);
    if (killing) await killing;
    owned.refresh(); owned.finished();
    if (signal?.aborted) throw new TalkingHeadError("cancelled", "Cancelled.", 499);
    if (timedOut) throw new TalkingHeadError("engine_failed", "The talking picture took too long and was stopped. Try a shorter line or a different picture.", 500);
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); clearInterval(watch); signal?.removeEventListener("abort", abort); }
}

async function encodeWithFfmpeg(job: { dir: string; frames: string[]; width: number; height: number; fps: number; audio: string | null; out: string }, signal: AbortSignal | undefined): Promise<Uint8Array> {
  const ffmpeg = await defaultToolbox.path("ffmpeg", () => {}, signal).catch((error) => { if (signal?.aborted) throw new TalkingHeadError("cancelled", "Cancelled.", 499); log("talking head: the video tools were not ready: %s", String(error instanceof Error ? error.message : error).slice(0, 300)); throw new TalkingHeadError("tool_setup_failed", "The video tools are not ready. Check this computer's internet connection and try again.", 503); });
  const child = Bun.spawn(encodeArgv(ffmpeg, job), { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  const abort = () => { try { child.kill(); } catch { /* it already ended */ } };
  signal?.addEventListener("abort", abort, { once: true });
  let finished = false;
  try {
    try {
      for (const file of job.frames) child.stdin.write(readFileSync(join(job.dir, file)));
      await child.stdin.end();
    } catch (error) { abort(); throw error; }
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    finished = true;
    if (signal?.aborted) throw new TalkingHeadError("cancelled", "Cancelled.", 499);
    if (code !== 0) throw new TalkingHeadError("encode_failed", `The clip could not be put together (${err.trim().split("\n").slice(-1)[0] ?? `exit ${code}`}). Try again.`, 500);
    return new Uint8Array(readFileSync(job.out));
  } finally { if (!finished) abort(); signal?.removeEventListener("abort", abort); }
}

/** CMake from the song engine's environment when that is installed, otherwise the one on this computer's path (the install says what to do when there is neither). */
function buildToolPath(): string { const own = songCmakePath(); return existsSync(own) ? own : Bun.which("cmake") ?? own; }

export const defaultTalkingHeadDeps: TalkingHeadDeps = {
  supported: () => process.platform === "darwin" && process.arch === "arm64",
  ready: () => talkingHeadReady(talkingHeadRoot()),
  ensureInstalled: (onStatus, signal) => ensureTalkingHeadInstalled(talkingHeadRoot(), buildToolPath(), (phase) => onStatus(`setting up talking pictures: ${phase}`), signal),
  program: () => talkingHeadPaths(talkingHeadRoot()).program,
  weights: () => talkingHeadPaths(talkingHeadRoot()).weights,
  runEngine: spawnEngine,
  encode: encodeWithFfmpeg,
  tmpDir: talkingHeadTmpDir,
};

function sniffExtension(bytes: Uint8Array): "png" | "jpg" { return bytes[0] === 0x89 && bytes[1] === 0x50 ? "png" : "jpg"; }

export class TalkingHeadService {
  private building: string | null = null;
  private busy = 0;
  private lastRun: string | null = null;
  constructor(private deps: TalkingHeadDeps = defaultTalkingHeadDeps) {}
  /** Tests only: swaps the dependencies. */
  useDeps(deps: TalkingHeadDeps): void { this.deps = deps; }

  status() {
    const supported = this.deps.supported();
    const state: TalkingHeadState = !supported ? "unsupported" : this.building ? "building" : this.busy > 0 ? "running" : this.deps.ready() ? "idle" : "needs-setup";
    return { state, phase: this.building, installed: this.deps.ready(), lastSuccessfulRun: this.lastRun, limits: TALKINGHEAD_LIMITS, fps: TALKINGHEAD_FPS, reason: supported ? null : `Talking pictures are not available on ${process.platform} ${process.arch} yet.` };
  }

  /** Checks what the caller sent, before anything starts. Throws a TalkingHeadError that says what to change. */
  validate(input: TalkingHeadInput): void {
    const audio = checkAudio(input.audio);
    if (audio) throw new TalkingHeadError(audio.code, audio.message, audio.status);
    const image = checkImage(input.image, imageDimensions(input.image));
    if (image) throw new TalkingHeadError(image.code, image.message, image.status);
    const motion = input.headMotion;
    if (motion !== undefined && (!Number.isFinite(motion) || motion < TALKINGHEAD_LIMITS.head_motion.min || motion > TALKINGHEAD_LIMITS.head_motion.max)) {
      throw new TalkingHeadError("bad_head_motion", `Head motion is a number from ${TALKINGHEAD_LIMITS.head_motion.min} to ${TALKINGHEAD_LIMITS.head_motion.max}.`, 422);
    }
  }

  /** Makes the clip. The caller (the job runner) holds the memory admission and the queue place, so this runs one engine process and returns. */
  async run(input: TalkingHeadInput, options: { signal?: AbortSignal; onStatus?: (status: string, fraction?: number) => void } = {}): Promise<TalkingHeadResult> {
    const onStatus = options.onStatus ?? (() => {});
    const { signal } = options;
    if (signal?.aborted) throw new TalkingHeadError("cancelled", "Cancelled.", 499);
    this.validate(input);
    if (!this.deps.supported()) throw new TalkingHeadError("unsupported", `Talking pictures are not available on ${process.platform} ${process.arch} yet.`, 503);
    this.busy += 1;
    const dir = join(this.deps.tmpDir(), crypto.randomUUID());
    const started = Date.now();
    try {
      if (!this.deps.ready()) {
        this.building = "setup";
        try { await this.deps.ensureInstalled((status) => { this.building = status; onStatus(status, 0.02); }, signal); }
        catch (error) {
          if (signal?.aborted) throw new TalkingHeadError("cancelled", "Cancelled.", 499);
          log("talking head: setup failed: %s", String(error instanceof Error ? error.message : error).slice(0, 300));
          throw new TalkingHeadError("setup_failed", "Talking pictures could not be set up. Check this computer's internet connection, and that the Xcode command line tools and CMake are installed, then try again.", 503);
        } finally { this.building = null; }
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const imagePath = join(dir, `portrait.${sniffExtension(input.image)}`);
      const audioPath = join(dir, "speech.wav");
      const framesDir = join(dir, "frames");
      writeFileSync(imagePath, input.image, { mode: 0o600 });
      writeFileSync(audioPath, input.audio, { mode: 0o600 });
      // The engine unpacks its model into the temporary folder: keep that inside this run's private folder so it is removed with it.
      const env = managedEnv({ TMPDIR: dir });
      const argv = talkingHeadArgv({ program: this.deps.program(), model: this.deps.weights(), audio: audioPath, image: imagePath, outDir: framesDir, seed: input.seed, headMotion: input.headMotion });
      onStatus("loading the model", 0.1);
      const seconds = readWav(input.audio)?.seconds ?? 0;
      let rendering = false;
      const run = await this.deps.runEngine(argv, dir, env, signal, (line) => {
        if (!rendering && /RGB output:/.test(line)) { rendering = true; onStatus("making the frames", 0.3); }
      });
      if (signal?.aborted) throw new TalkingHeadError("cancelled", "Cancelled.", 499);
      if (run.code !== 0) {
        const failure = classifyFailure(`${run.stdout}\n${run.stderr}`);
        if (failure.code === "engine_failed") log("talking head: the engine exited %d: %s", run.code, run.stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300));
        throw new TalkingHeadError(failure.code, failure.message, failure.status);
      }
      const format = parseOutputFormat(run.stdout) ?? parseOutputFormat(run.stderr);
      const frames = existsSync(framesDir) ? readdirSync(framesDir).filter((name) => name.endsWith(".rgb")).sort() : [];
      if (!format || frames.length === 0) throw new TalkingHeadError("engine_failed", "The talking picture could not be made. Try again, and if it keeps failing send a different picture.", 500);
      onStatus("putting the clip together", 0.85);
      const out = join(dir, "clip.mp4");
      const mp4 = await this.deps.encode({ dir: framesDir, frames, width: format.width, height: format.height, fps: format.fps, audio: input.withAudio ? audioPath : null, out }, signal);
      this.lastRun = new Date().toISOString();
      onStatus("ready", 1);
      return { mp4, width: format.width, height: format.height, fps: format.fps, frames: frames.length, seconds: Math.round((frames.length / format.fps) * 100) / 100 || seconds, seed: input.seed ?? null, faceBox: null, ms: Date.now() - started, peakBytes: parsePeakFootprint(run.stderr), hasAudio: input.withAudio };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      this.busy -= 1;
    }
  }
}

export const talkingHead = new TalkingHeadService();

/** Removes any picture or frame a crash left in the temporary folder; called once when the Stack starts. */
export function sweepTalkingHeadTmp(dir = talkingHeadTmpDir()): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* nothing there */ }
}

/** Results wait ten minutes in memory (newest six) and are never written to disk or logged. */
const results = new Map<string, { result: TalkingHeadResult; at: number }>();
export function keepTalkingHeadResult(id: string, result: TalkingHeadResult, now = Date.now()): void {
  for (const [key, value] of results) if (now - value.at > RESULT_TTL_MS) results.delete(key);
  results.set(id, { result, at: now });
  const timer = setTimeout(() => { if (results.get(id)?.result === result) results.delete(id); }, RESULT_TTL_MS + 1_000);
  (timer as { unref?: () => void }).unref?.();
  while (results.size > RESULT_KEEP) results.delete(results.keys().next().value as string);
}
export function takeTalkingHeadResult(id: string, now = Date.now()): TalkingHeadResult | null {
  const kept = results.get(id);
  if (!kept) return null;
  if (now - kept.at > RESULT_TTL_MS) { results.delete(id); return null; }
  return kept.result;
}
export function dropTalkingHeadResults(): void { results.clear(); }

/** The request bytes wait here between the route and the job runner, so a picture never sits in a job record or on the event feed.
 * An entry leaves when the runner takes it, when the route's submit is refused, or when its job ended without running (a queued job cancelled): `pruneTalkingHeadStash` drops those. */
const pending = new Map<string, TalkingHeadInput & { at: number; job: string | null }>();
export function stashTalkingHeadInput(token: string, input: TalkingHeadInput): void {
  const now = Date.now();
  for (const [key, value] of pending) if (now - value.at > 30 * 60_000) pending.delete(key);
  pending.set(token, { ...input, at: now, job: null });
  ensureStashSweep();
}
/** Says which job will take this token, so the entry can be dropped when that job ends without taking it. */
export function bindTalkingHeadInput(token: string, job: string): void { const kept = pending.get(token); if (kept) kept.job = job; }
export function dropTalkingHeadInput(token: string): void { pending.delete(token); }
export function pendingTalkingHeadInputs(): number { return pending.size; }
export function pruneTalkingHeadStash(): void {
  for (const [key, value] of pending) {
    if (!value.job) continue;
    const state = getJob(value.job)?.state;
    if (state !== "queued" && state !== "running") pending.delete(key);
  }
}
let sweepTimer: ReturnType<typeof setInterval> | null = null;
function ensureStashSweep(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => { pruneTalkingHeadStash(); if (pending.size === 0 && sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } }, 5_000);
  (sweepTimer as { unref?: () => void }).unref?.();
}
export function unstashTalkingHeadInput(token: string): TalkingHeadInput | null {
  const kept = pending.get(token) ?? null;
  pending.delete(token);
  if (!kept) return null;
  const { at: _at, job: _job, ...input } = kept;
  return input;
}
