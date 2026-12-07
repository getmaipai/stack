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
  lipsync?: (input: { footage: string; voice: string; out: string; toolsDir?: string; signal?: AbortSignal }) => Promise<LipsyncResult>;
}
export interface LipsyncDeliveredResult { applied: boolean; code: "applied" | "no_voice" | "unsupported" | "environment_missing" | "failed" | "cancelled" | "mismatch" | "no_face" }

export async function lipsyncDelivered(input: LipsyncDeliveredInput): Promise<LipsyncDeliveredResult> {
  const voice = join(input.workDir, "lipsync-voice.wav"), synced = join(input.workDir, "lipsync-raw.mp4"), final = join(input.workDir, "lipsync-final.mp4");
  const cleanup = () => { for (const file of [voice, synced, final]) rmSync(file, { force: true }); };
  try {
    const before = await probeFile(input.run, input.ffprobe, input.video, input.signal);
    if (!before.has_video || !before.has_audio || before.width === null || before.height === null) return { applied: false, code: "no_voice" };
    const fps = before.streams.find((s) => s.type === "video" && !s.cover_art)?.fps ?? 24;
    const extracted = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", input.video, "-vn", "-ac", "1", "-ar", "16000", voice], { ...(input.signal ? { signal: input.signal } : {}) });
    if (extracted.code !== 0) return { applied: false, code: "failed" };
    const run = input.lipsync ?? realLipsync;
    const made = await run({ footage: input.video, voice, out: synced, toolsDir: dirname(input.ffmpeg), ...(input.signal ? { signal: input.signal } : {}) });
    if (!made.ok) return { applied: false, code: made.code === "unsupported" || made.code === "environment_missing" || made.code === "cancelled" || made.code === "no_face" ? made.code : "failed" };
    // The tool writes 25 fps and carries the 16 kHz mono copy of the voice it listened to (nothing above 8 kHz: it sounds like a tin can). The film keeps the
    // clip's own frame rate, size and length, and the clip's own sound track, copied untouched.
    const normalized = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", synced, "-i", input.video, "-map", "0:v:0", "-map", "1:a:0", "-vf", `fps=${fps}`, "-c:v", "libx264", "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", final], { ...(input.signal ? { signal: input.signal } : {}) });
    if (normalized.code !== 0) return { applied: false, code: "failed" };
    const after = await probeFile(input.run, input.ffprobe, final, input.signal);
    if (after.width !== before.width || after.height !== before.height || !after.has_audio || before.duration_s === null || after.duration_s === null || Math.abs(after.duration_s - before.duration_s) > 0.2) return { applied: false, code: "mismatch" };
    copyFileSync(final, input.video);
    return { applied: true, code: "applied" };
  } catch { return { applied: false, code: input.signal?.aborted ? "cancelled" : "failed" }; }
  finally { cleanup(); }
}
