// LIPSYNC-02: after a clip with spoken lines is delivered, its own voice track drives a second pass that re-animates only the mouth (lipsync.ts). The pass is
// best effort: a missing tool, no voice, no face or any failure leaves the delivered clip exactly as it was, and never fails the job.
import { copyFileSync, rmSync } from "@/lib/fs";
import { dirname, join } from "node:path";
import { probeFile } from "@/media/probe";
import type { Runner } from "@/media/run";
import { lipsync as realLipsync, type LipsyncResult } from "./lipsync";

export interface LipsyncDeliveredInput {
  /** The delivered clip; replaced in place only when the pass worked and the result matches it in size and length. */
  video: string; workDir: string; ffmpeg: string; ffprobe: string; run: Runner; signal?: AbortSignal;
  /** A clean recording of the spoken lines (a WAV from the Stack's speech). When given, it replaces the clip's own sound track first (fitted to the clip's length),
   *  and the mouth pass then follows it. The swap stands even when the mouth pass cannot run. */
  voiceFile?: string;
  lipsync?: (input: { footage: string; voice: string; out: string; toolsDir?: string; signal?: AbortSignal }) => Promise<LipsyncResult>;
}
export interface LipsyncDeliveredResult { applied: boolean; voiceSwapped?: boolean; code: "applied" | "no_voice" | "unsupported" | "environment_missing" | "failed" | "cancelled" | "mismatch" | "no_face" }

/** The longest speed-up a too-long line gets before its end is cut: past this the voice sounds hurried. */
const MAX_TEMPO = 1.25;

/** Fits the clean voice to the clip (a short line gets silence after it, a long one a little speed-up, then a cut) and lays it under the clip's picture. True when the clip now carries it. */
async function swapVoice(input: LipsyncDeliveredInput, seconds: number): Promise<boolean> {
  const fitted = join(input.workDir, "lipsync-clean.m4a"), swapped = join(input.workDir, "lipsync-swapped.mp4");
  try {
    const spoken = await probeFile(input.run, input.ffprobe, input.voiceFile!, input.signal);
    if (!spoken.has_audio || spoken.duration_s === null || spoken.duration_s <= 0) return false;
    const tempo = Math.min(MAX_TEMPO, Math.max(1, spoken.duration_s / seconds));
    const filter = `${tempo > 1.001 ? `atempo=${tempo.toFixed(4)},` : ""}apad=whole_dur=${seconds.toFixed(3)},atrim=0:${seconds.toFixed(3)}`;
    const made = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", input.voiceFile!, "-vn", "-af", filter, "-ar", "48000", "-ac", "2", "-c:a", "aac", "-b:a", "192k", fitted], { ...(input.signal ? { signal: input.signal } : {}) });
    if (made.code !== 0) return false;
    const laid = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", input.video, "-i", fitted, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "copy", "-t", seconds.toFixed(3), "-movflags", "+faststart", swapped], { ...(input.signal ? { signal: input.signal } : {}) });
    if (laid.code !== 0) return false;
    const after = await probeFile(input.run, input.ffprobe, swapped, input.signal);
    if (!after.has_video || !after.has_audio || after.duration_s === null || Math.abs(after.duration_s - seconds) > 0.2) return false;
    copyFileSync(swapped, input.video);
    return true;
  } catch { return false; }
  finally { for (const file of [fitted, swapped]) rmSync(file, { force: true }); }
}

export async function lipsyncDelivered(input: LipsyncDeliveredInput): Promise<LipsyncDeliveredResult> {
  const voice = join(input.workDir, "lipsync-voice.wav"), synced = join(input.workDir, "lipsync-raw.mp4"), final = join(input.workDir, "lipsync-final.mp4");
  const cleanup = () => { for (const file of [voice, synced, final]) rmSync(file, { force: true }); };
  let voiceSwapped = false;
  try {
    let before = await probeFile(input.run, input.ffprobe, input.video, input.signal);
    if (input.voiceFile && before.has_video && before.duration_s !== null && before.duration_s > 0) {
      voiceSwapped = await swapVoice(input, before.duration_s);
      if (voiceSwapped) before = await probeFile(input.run, input.ffprobe, input.video, input.signal);
    }
    const kept = voiceSwapped ? { voiceSwapped: true } : {};
    if (!before.has_video || !before.has_audio || before.width === null || before.height === null) return { applied: false, ...kept, code: "no_voice" };
    const fps = before.streams.find((s) => s.type === "video" && !s.cover_art)?.fps ?? 24;
    const extracted = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", input.video, "-vn", "-ac", "1", "-ar", "16000", voice], { ...(input.signal ? { signal: input.signal } : {}) });
    if (extracted.code !== 0) return { applied: false, ...kept, code: "failed" };
    const run = input.lipsync ?? realLipsync;
    const made = await run({ footage: input.video, voice, out: synced, toolsDir: dirname(input.ffmpeg), ...(input.signal ? { signal: input.signal } : {}) });
    if (!made.ok) return { applied: false, ...kept, code: made.code === "unsupported" || made.code === "environment_missing" || made.code === "cancelled" || made.code === "no_face" ? made.code : "failed" };
    // The tool writes 25 fps and carries the 16 kHz mono copy of the voice it listened to (nothing above 8 kHz: it sounds like a tin can). The film keeps the
    // clip's own frame rate, size and length, and the clip's own sound track, copied untouched.
    const normalized = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", synced, "-i", input.video, "-map", "0:v:0", "-map", "1:a:0", "-vf", `fps=${fps}`, "-c:v", "libx264", "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", final], { ...(input.signal ? { signal: input.signal } : {}) });
    if (normalized.code !== 0) return { applied: false, ...kept, code: "failed" };
    const after = await probeFile(input.run, input.ffprobe, final, input.signal);
    if (after.width !== before.width || after.height !== before.height || !after.has_audio || before.duration_s === null || after.duration_s === null || Math.abs(after.duration_s - before.duration_s) > 0.2) return { applied: false, ...kept, code: "mismatch" };
    copyFileSync(final, input.video);
    return { applied: true, ...kept, code: "applied" };
  } catch { return { applied: false, ...(voiceSwapped ? { voiceSwapped: true } : {}), code: input.signal?.aborted ? "cancelled" : "failed" }; }
  finally { cleanup(); }
}
