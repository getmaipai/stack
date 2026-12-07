// LIPSYNC-01: re-animates only the mouth of a rendered talking-head clip from a voice track (MuseTalk 1.5 on Core ML, via the pinned fast-lipsync tool).
// The clip keeps its own look; the tool draws new mouth shapes from the audio and blends them back. Apple silicon only. No network except the one-time install.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "@/lib/fs";
import { randomUUID } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import { managedEnv } from "@/lib/uvEnvironment";
import { engineTagRoot } from "@/lib/store/layout";
import patch from "./fast-lipsync.patch" with { type: "file" };

export const LIPSYNC_NAME = "lipsync";
export const LIPSYNC_VERSION = "1.0.0";
export const FAST_LIPSYNC_REPO = "https://github.com/Lulzx/fast-lipsync";
export const FAST_LIPSYNC_COMMIT = "8ccdca9493a4ef5371f07eeadcb64c436a8fff3c";

export function lipsyncAvailableOn(platform = process.platform, arch = process.arch): boolean { return platform === "darwin" && arch === "arm64"; }
export function lipsyncRoot(): string { return process.env.LIPSYNC_ROOT_OVERRIDE || engineTagRoot(LIPSYNC_NAME, LIPSYNC_VERSION); }
export function lipsyncReady(): boolean {
  const tool = join(lipsyncRoot(), "fast-lipsync");
  return existsSync(join(tool, "models", "coreml", "musetalk_unet_b8.mlpackage")) && existsSync(join(tool, ".venv", "bin", "python"));
}

export interface LipsyncInput {
  footage: string; voice: string; out: string;
  /** "same" (default) keeps the mouth closed in silence; "open" borrows the most open mouth of the clip as the reference. */
  ref?: "same" | "open";
  /** Second of the footage to start from. */
  start?: number; signal?: AbortSignal;
  /** The folder holding ffmpeg and ffprobe: the tool calls both by name, and a service has no Homebrew on its PATH. */
  toolsDir?: string;
}
export type LipsyncResult = { ok: true; out: string; seconds: number } | { ok: false; line: string; code?: string };
export type LipsyncRunner = (command: string[], env: Record<string, string>, signal?: AbortSignal, cwd?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

let runner: LipsyncRunner = async (command, env, signal, cwd) => {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env, ...(cwd ? { cwd } : {}) });
  const abort = () => child.kill(); signal?.addEventListener("abort", abort, { once: true });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  signal?.removeEventListener("abort", abort); return { code, stdout, stderr };
};
export function __setLipsyncRunnerForTests(next: LipsyncRunner | null): void { runner = next ?? runner; }
const defaultProbe = async (file: string, toolsDir?: string): Promise<number> => {
  const ffprobe = toolsDir ? join(toolsDir, "ffprobe") : process.env.STACK_MEDIA_FFPROBE ?? "ffprobe";
  try { const r = await runner([ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], lipsyncEnv(toolsDir), undefined); return Number.parseFloat(r.stdout.trim()) || 0; } catch { return 0; }
};
let probe: (file: string, toolsDir?: string) => Promise<number> = defaultProbe;
export function __setLipsyncProbeForTests(next: ((file: string, toolsDir?: string) => Promise<number>) | null): void { probe = next ?? defaultProbe; }

const UNSUPPORTED = "Lip sync needs a Mac with Apple silicon.";
const NOT_INSTALLED = "The lip-sync tool is not installed yet. Install it from the AI and models page, then try again.";
const FAILED = "The lip sync could not finish. Try a shorter clip.";
const NO_FACE = "No face large enough to match the lips was found, so the clip was kept as made. Try a closer shot of the speaker.";
/** The tool's exit code for "no face, or the face is too small" (NO_FACE_EXIT in the patch). */
const NO_FACE_EXIT = 3;
const INSTALL_FAILED = "The lip-sync tool could not be installed. Check the internet connection and disk space, then try again.";

/** The tool's environment: the Stack's ffmpeg folder first, then the usual Mac tool folders, so ffmpeg and ffprobe are found when the Stack runs as a service. */
export function lipsyncEnv(toolsDir?: string): Record<string, string> {
  const path = [toolsDir, process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter((part): part is string => !!part).join(delimiter);
  return managedEnv({ PYTHONUNBUFFERED: "1", PATH: path });
}

export function lipsyncArgs(input: LipsyncInput): string[] {
  return ["zsh", join(lipsyncRoot(), "fast-lipsync", "lipsync.sh"), input.footage, input.voice, input.out, "--ref", input.ref ?? "same", ...(input.start != null ? ["--start", String(input.start)] : [])];
}

export async function installLipsync(onProgress: (phase: string) => void = () => {}, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; line: string; code?: string }> {
  if (!lipsyncAvailableOn()) return { ok: false, line: UNSUPPORTED, code: "unsupported" };
  const root = lipsyncRoot(); const tool = join(root, "fast-lipsync"); mkdirSync(root, { recursive: true });
  const patchFile = join(root, "fast-lipsync.patch"); writeFileSync(patchFile, await Bun.file(patch).text());
  const env = managedEnv({ UV_VENV_CLEAR: "1" });
  const steps: Array<[string, string[], string | undefined]> = [
    ["clone", ["git", "clone", FAST_LIPSYNC_REPO, tool], undefined],
    ["checkout", ["git", "-C", tool, "checkout", FAST_LIPSYNC_COMMIT], undefined],
    ["patch", ["git", "-C", tool, "apply", patchFile], undefined],
    ["setup", ["zsh", join(tool, "setup.sh")], tool],
  ];
  for (const [phase, command, cwd] of steps) {
    onProgress(phase);
    let r; try { r = await runner(command, env, signal, cwd); } catch { return { ok: false, line: INSTALL_FAILED }; }
    if (signal?.aborted) return { ok: false, line: "The install was cancelled.", code: "cancelled" };
    if (r.code !== 0) return { ok: false, line: INSTALL_FAILED };
  }
  return { ok: true };
}

/** An installed tool carries the patch it was installed with. When ours has changed, the tool's own files go back to the pinned commit and the new patch goes on;
 *  the models and the Python environment are not touched, so nothing is downloaded again. */
async function syncPatch(env: Record<string, string>): Promise<boolean> {
  const root = lipsyncRoot(), tool = join(root, "fast-lipsync"), file = join(root, "fast-lipsync.patch"), next = `${file}.next`;
  const want = await Bun.file(patch).text();
  if (existsSync(file) && readFileSync(file, "utf8") === want) return true;
  writeFileSync(next, want);
  for (const command of [["git", "-C", tool, "checkout", "--", "."], ["git", "-C", tool, "apply", next]]) { const r = await runner(command, env); if (r.code !== 0) return false; }
  renameSync(next, file); return true;
}

export async function lipsync(input: LipsyncInput): Promise<LipsyncResult> {
  if (!lipsyncAvailableOn()) return { ok: false, line: UNSUPPORTED, code: "unsupported" };
  if (!lipsyncReady()) return { ok: false, line: NOT_INSTALLED, code: "environment_missing" };
  // The tool caches face boxes and face pictures under the footage's file name. Every delivered clip is called video.mp4, so a second clip got the first clip's
  // face pasted at the first clip's position. Each run therefore gets a name of its own, and its cache is removed afterwards.
  const stem = `clip-${randomUUID()}`, link = join(dirname(input.out), `${stem}.mp4`), cache = join(lipsyncRoot(), "fast-lipsync", "cache", "avatar", stem);
  const env = lipsyncEnv(input.toolsDir);
  let r; try {
    if (!(await syncPatch(env))) return input.signal?.aborted ? { ok: false, line: "The lip sync was cancelled before it finished.", code: "cancelled" } : { ok: false, line: FAILED };
    symlinkSync(input.footage, link);
    r = await runner(lipsyncArgs({ ...input, footage: link }), env, input.signal);
  } catch { return { ok: false, line: FAILED }; }
  finally { rmSync(link, { force: true }); rmSync(cache, { recursive: true, force: true }); }
  if (input.signal?.aborted) return { ok: false, line: "The lip sync was cancelled before it finished.", code: "cancelled" };
  if (r.code === NO_FACE_EXIT) return { ok: false, line: NO_FACE, code: "no_face" };
  if (r.code !== 0 || !existsSync(input.out)) return { ok: false, line: FAILED };
  return { ok: true, out: input.out, seconds: await probe(input.out, input.toolsDir) };
}
