// LIPSYNC-02, LIPSYNC-03: what happens to a delivered clip that speaks lines. The model's own voice sounds canned, so the clip gets a clean one: a recording the
// caller sent (`voiceFile`), or the lines spoken by the Stack's own voice engine (`spokenLines`). The clean voice is laid in like a film dub, paced to the words
// the clip itself said (voiceFit.ts), so the mouth in the picture already matches it and the picture is left alone. Only when the voice could not be paced to
// the clip's words does the mouth pass re-animate the lips to follow it (lipsync.ts). Every step is best effort: a missing engine or tool, no voice, no face or
// any failure leaves the clip as it was after the last step that worked, and never fails the job.
import { copyFileSync, readFileSync, rmSync } from "@/lib/fs";
import { dirname, join } from "node:path";
import { probeFile } from "@/media/probe";
import type { Runner } from "@/media/run";
import { decodeMouthWave } from "@/speech/mouthTimings";
import type { TimedWord } from "@/speech/transcriptSpans";
import { recognizerWords, speakLines as realSpeakLines, type SpeakLinesInput, type SpeakLinesResult } from "./clipVoice";
import { lipsync as realLipsync, type LipsyncResult } from "./lipsync";
import { fitVoice as realFitVoice, medianPitch, type FitVoiceInput, type FitVoiceResult } from "./voiceFit";

/** When the mouth is re-animated. "auto": only after a clean voice was laid in that could not be paced to the clip's own words. "always": every time (the clip's
 *  own voice drives it when there is no clean one). "never": the picture is never touched.
 *  Why not always: measured on the live Boost and Max clips of 2026-12-06, the model's own mouth closes on m, b and p and opens on vowels in step with its voice
 *  about as well as the re-animated one does, moves more, and has no blend to go wrong; the re-animated mouth is softer and smaller. */
export type MouthMode = "auto" | "always" | "never";

export interface LipsyncDeliveredInput {
  /** The delivered clip; replaced in place only by a step that worked and whose result matches it in size and length. */
  video: string; workDir: string; ffmpeg: string; ffprobe: string; run: Runner; signal?: AbortSignal;
  /** A clean recording of the spoken lines (WAV, MP3 or M4A). It replaces the clip's own sound track, paced to the clip. */
  voiceFile?: string;
  /** The spoken lines as text: with no `voiceFile`, the Stack's voice engine speaks them (a clip with no sound of its own has no speaker to match, so it gets none). */
  spokenLines?: readonly string[];
  mouth?: MouthMode;
  lipsync?: (input: { footage: string; voice: string; out: string; toolsDir?: string; signal?: AbortSignal }) => Promise<LipsyncResult>;
  /** Seams a test replaces: the voice engine, the fit, and the recognizer's word times. */
  speak?: (input: SpeakLinesInput) => Promise<SpeakLinesResult>;
  fit?: (input: FitVoiceInput) => Promise<FitVoiceResult>;
  words?: (samples: Float32Array) => Promise<TimedWord[] | null>;
}
export interface LipsyncDeliveredResult {
  /** The mouth was re-animated. */
  applied: boolean;
  /** The clip now carries the clean voice; `voiceAligned` says it was paced to the clip's own words, `voice` names the starter voice when the Stack spoke it. */
  voiceSwapped?: boolean; voiceAligned?: boolean; voice?: string;
  code: "applied" | "mouth_kept" | "no_voice" | "unsupported" | "environment_missing" | "failed" | "cancelled" | "mismatch" | "no_face";
}

const quiet = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];

export async function lipsyncDelivered(input: LipsyncDeliveredInput): Promise<LipsyncDeliveredResult> {
  const file = (name: string) => join(input.workDir, name), options = { ...(input.signal ? { signal: input.signal } : {}) };
  const voice = file("lipsync-voice.wav"), synced = file("lipsync-raw.mp4"), final = file("lipsync-final.mp4"), spoken = file("lipsync-spoken.wav"), fitted = file("lipsync-clean.wav"), swapped = file("lipsync-swapped.mp4");
  const kept: { voiceSwapped?: boolean; voiceAligned?: boolean; voice?: string } = {};
  try {
    let before = await probeFile(input.run, input.ffprobe, input.video, input.signal);
    if (!before.has_video || before.width === null || before.height === null || before.duration_s === null || before.duration_s <= 0) return { applied: false, code: "no_voice" };
    const extract = async (): Promise<boolean> => (await input.run([input.ffmpeg, ...quiet, "-i", input.video, "-vn", "-ac", "1", "-ar", "16000", voice], options)).code === 0;

    // 1. The clean voice: the caller's recording, or the lines spoken here in a starter voice picked from the pitch of the clip's own voice.
    let recording = input.voiceFile;
    if (!recording && input.spokenLines?.length && before.has_audio && await extract()) {
      const own = decodeMouthWave(new Uint8Array(readFileSync(voice)));
      const said = await (input.speak ?? realSpeakLines)({ lines: input.spokenLines, pitchHz: medianPitch(own.samples, own.sampleRate), out: spoken, ...options });
      if (said.ok) { recording = spoken; kept.voice = said.voice; }
    }
    // 2. Laid in like a dub. The picture is copied untouched; the voice is the only thing encoded.
    if (recording) {
      const fit = await (input.fit ?? realFitVoice)({ recording, clip: input.video, clipHasSound: before.has_audio, clipSeconds: before.duration_s, out: fitted, workDir: input.workDir, ffmpeg: input.ffmpeg, run: input.run, words: input.words ?? recognizerWords, ...options });
      if (fit.ok && (await input.run([input.ffmpeg, ...quiet, "-i", input.video, "-i", fitted, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", swapped], options)).code === 0) {
        const laid = await probeFile(input.run, input.ffprobe, swapped, input.signal);
        if (laid.has_video && laid.has_audio && laid.duration_s !== null && Math.abs(laid.duration_s - before.duration_s) <= 0.2) {
          copyFileSync(swapped, input.video); before = laid; kept.voiceSwapped = true; if (fit.aligned) kept.voiceAligned = true;
        }
      }
      if (!kept.voiceSwapped) delete kept.voice;
    }
    // 3. The mouth, only when asked for or needed.
    const mode = input.mouth ?? "auto";
    if (mode === "never" || (mode === "auto" && !(kept.voiceSwapped && !kept.voiceAligned))) return { applied: false, ...kept, code: before.has_audio ? "mouth_kept" : "no_voice" };
    if (!before.has_audio) return { applied: false, ...kept, code: "no_voice" };
    const fps = before.streams.find((s) => s.type === "video" && !s.cover_art)?.fps ?? 24;
    if (!(await extract())) return { applied: false, ...kept, code: "failed" };
    const run = input.lipsync ?? realLipsync;
    const made = await run({ footage: input.video, voice, out: synced, toolsDir: dirname(input.ffmpeg), ...options });
    if (!made.ok) return { applied: false, ...kept, code: made.code === "unsupported" || made.code === "environment_missing" || made.code === "cancelled" || made.code === "no_face" ? made.code : "failed" };
    // The tool writes 25 fps and carries the 16 kHz mono copy of the voice it listened to (nothing above 8 kHz: it sounds like a tin can). The film keeps the
    // clip's own frame rate, size and length, and the clip's sound track (its own, or the clean voice laid in above), copied untouched.
    const normalized = await input.run([input.ffmpeg, ...quiet, "-i", synced, "-i", input.video, "-map", "0:v:0", "-map", "1:a:0", "-vf", `fps=${fps}`, "-c:v", "libx264", "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", final], options);
    if (normalized.code !== 0) return { applied: false, ...kept, code: "failed" };
    const after = await probeFile(input.run, input.ffprobe, final, input.signal);
    if (after.width !== before.width || after.height !== before.height || !after.has_audio || before.duration_s === null || after.duration_s === null || Math.abs(after.duration_s - before.duration_s) > 0.2) return { applied: false, ...kept, code: "mismatch" };
    copyFileSync(final, input.video);
    return { applied: true, ...kept, code: "applied" };
  } catch { return { applied: false, ...kept, code: input.signal?.aborted ? "cancelled" : "failed" }; }
  finally { for (const leftover of [voice, synced, final, spoken, fitted, swapped]) rmSync(leftover, { force: true }); }
}
