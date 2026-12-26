// PERCEPT-15: split a video into changed frames and its sound track with ffmpeg, no model. Everything lives in one temp directory that is always removed.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "@/lib/fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FFMPEG = process.env.VIDEO_FFMPEG || "ffmpeg";
const MAX_FRAMES = 16;
const KILL_AFTER_MS = 60_000;

export interface SplitFrame {
  at_ms: number;
  jpeg_b64: string;
}

export interface SplitResult {
  frames: SplitFrame[];
  audio_wav_b64: string | null;
  duration_ms: number;
}

/** Runs ffmpeg with a hard 60 s kill, returning stdout and stderr. */
const runFfmpeg = async (args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string; code: number }> => {
  const proc = Bun.spawn([FFMPEG, "-protocol_whitelist", "file", ...args], { stdout: "pipe", stderr: "pipe" });
  const killer = setTimeout(() => proc.kill("SIGKILL"), KILL_AFTER_MS);
  const abort = () => proc.kill("SIGKILL");
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    return { stdout, stderr, code };
  } finally {
    clearTimeout(killer);
    signal?.removeEventListener("abort", abort);
  }
};

/** Parses "Duration: 00:00:06.00" from ffmpeg output into milliseconds. */
const parseDurationMs = (text: string): number => {
  const match = text.match(/Duration:\s*(\d+):(\d{2}):(\d{2})\.(\d+)/);
  if (!match) return 0;
  const [, h, m, s, frac] = match;
  return Number(h) * 3600000 + Number(m) * 60000 + Number(s) * 1000 + Math.round(Number(`0.${frac}`) * 1000);
};

/** True when ffmpeg reports an audio stream. */
const hasAudioStream = (stderr: string): boolean => /Stream\s+#\d+:\d+.*:\s*Audio:/.test(stderr);

/** Splits one uploaded video: up to 16 JPEGs at scene changes, the sound as 16 kHz mono WAV when present, and the duration. */
/** Only real mp4/mov (ftyp box) and webm/mkv (EBML) files reach ffmpeg: a playlist or script file could make it read other files or the network. */
const looksLikeVideo = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 12) return false;
  const ftyp = String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp";
  const ebml = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  return ftyp || ebml;
};

export const splitVideo = async (bytes: Uint8Array, signal?: AbortSignal): Promise<SplitResult> => {
  if (!looksLikeVideo(bytes)) throw new Error("not a readable video");
  const dir = mkdtempSync(join(tmpdir(), "video-split-"));
  try {
    const input = join(dir, "input.bin");
    await Bun.write(input, bytes);

    const probe = await runFfmpeg(["-hide_banner", "-i", input, "-f", "null", "-"], signal);
    if (probe.code !== 0) throw new Error("not a readable video");
    const durationMs = parseDurationMs(probe.stderr);
    const audio = hasAudioStream(probe.stderr);

    // rgb24 before select so chroma-only changes (equal luma colors) still score as scene changes.
    const shots = await runFfmpeg(["-y", "-loglevel", "info", "-i", input, "-vf", "format=rgb24,select='eq(n,0)+gt(scene,0.3)',showinfo", "-fps_mode", "vfr", "-frames:v", String(MAX_FRAMES), join(dir, "frame_%03d.jpg")], signal);
    const times: number[] = [];
    for (const line of shots.stderr.split("\n")) {
      const match = line.match(/pts_time:([\d.]+)/);
      if (match) times.push(Math.round(Number(match[1]) * 1000));
    }
    const files = readdirSync(dir).filter((name) => /^frame_\d+\.jpg$/.test(name)).sort();
    const frames: SplitFrame[] = files.map((name, index) => ({ at_ms: times[index] ?? 0, jpeg_b64: Buffer.from(readFileSync(join(dir, name))).toString("base64") }));

    let audioWavB64: string | null = null;
    if (audio) {
      const wav = await runFfmpeg(["-y", "-loglevel", "error", "-i", input, "-vn", "-map", "0:a:0", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", join(dir, "audio.wav")], signal);
      if (wav.code === 0) audioWavB64 = Buffer.from(readFileSync(join(dir, "audio.wav"))).toString("base64");
    }

    return { frames, audio_wav_b64: audioWavB64, duration_ms: durationMs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
