// LIPSYNC-03: lays a clean recording of a clip's spoken lines into the clip the way a film is dubbed. The model's own voice sounds canned, but the picture's
// mouth already follows it (measured 2026-12-07), so the clean voice is paced to it: each stretch of the recording between its own pauses is placed where the
// clip said the same words (word times from the Stack's recognizer, for both tracks) and sped up or slowed a little to last as long. The picture then needs no
// change. Without word times (no recognizer, or the clip said other words) the recording is laid over the clip's stretch of speech at one pace instead, and the
// caller re-animates the mouth to follow it.
import { readFileSync, rmSync } from "@/lib/fs";
import { join } from "node:path";
import type { Runner } from "@/media/run";
import { decodeMouthWave } from "@/speech/mouthTimings";
import type { TimedWord } from "@/speech/transcriptSpans";

const FRAME_S = 0.02;
/** How far a stretch of the recording may be sped up or slowed to last as long as the clip's own words. Past this a voice sounds hurried or dragged. */
export const DUB_TEMPO = { min: 0.8, max: 1.35 };
/** The same for a recording laid in whole, with no word times to go by. */
export const PLAIN_TEMPO = { min: 0.8, max: 1.25 };
/** The loudness the laid-in voice is brought to (LUFS, measured on the finished two-channel track) and the highest peak it may reach. */
export const VOICE_LOUDNESS = { lufs: -16, peak: 0.84 };

/** The loudness of a voice in 20 ms steps, and the level above which a step counts as speech (26 dB under the loud parts). */
export interface VoiceLevel { rms: Float32Array; threshold: number; seconds: number }
export function voiceLevel(samples: Float32Array, rate: number): VoiceLevel {
  const size = Math.max(1, Math.round(rate * FRAME_S)), count = Math.floor(samples.length / size), rms = new Float32Array(count);
  for (let frame = 0; frame < count; frame++) { let sum = 0; for (let i = frame * size, end = i + size; i < end; i++) sum += samples[i]! * samples[i]!; rms[frame] = Math.sqrt(sum / size); }
  const loud = count ? Float32Array.from(rms).sort()[Math.min(count - 1, Math.floor(count * 0.9))]! : 0;
  return { rms, threshold: loud < 1e-4 ? Number.POSITIVE_INFINITY : loud * 10 ** (-26 / 20), seconds: samples.length / rate };
}
const loudAt = (level: VoiceLevel, frame: number): boolean => frame >= 0 && frame < level.rms.length && level.rms[frame]! > level.threshold;

/** The stretches of speech in a voice: runs of loud steps, joined across pauses shorter than `pause` seconds; a run under 60 ms is a click, not speech. */
export function speechRuns(level: VoiceLevel, pause = 0.2): Array<{ from: number; to: number }> {
  const runs: Array<{ from: number; to: number }> = [];
  for (let frame = 0; frame < level.rms.length; frame++) {
    if (!loudAt(level, frame)) continue;
    let end = frame; while (loudAt(level, end + 1)) end++;
    const from = frame * FRAME_S, to = (end + 1) * FRAME_S, last = runs[runs.length - 1];
    if (last && from - last.to < pause) last.to = to; else if (to - from >= 0.06) runs.push({ from, to });
    frame = end;
  }
  return runs;
}
/** The first moment of speech at or after `from` (looking no later than `until`), and the last one at or before `until`. Null when it is quiet all the way. */
function firstLoud(level: VoiceLevel, from: number, until: number): number | null {
  for (let frame = Math.max(0, Math.floor(from / FRAME_S)), end = Math.min(level.rms.length - 1, Math.ceil(until / FRAME_S)); frame <= end; frame++) if (loudAt(level, frame) && loudAt(level, frame + 1)) return frame * FRAME_S;
  return null;
}
function lastLoud(level: VoiceLevel, from: number, until: number): number | null {
  for (let frame = Math.min(level.rms.length - 1, Math.ceil(until / FRAME_S) - 1), start = Math.max(0, Math.floor(from / FRAME_S)); frame >= start; frame--) if (loudAt(level, frame) && loudAt(level, frame - 1)) return (frame + 1) * FRAME_S;
  return null;
}

/** The speaker's pitch in Hz (the median over the voiced parts), or null when nothing in the track is voiced. Autocorrelation, 70 to 400 Hz. */
export function medianPitch(samples: Float32Array, rate: number): number | null {
  const level = voiceLevel(samples, rate); if (!Number.isFinite(level.threshold)) return null;
  const size = Math.round(rate * 0.04), low = Math.floor(rate / 400), high = Math.ceil(rate / 70), found: number[] = [];
  for (let at = 0; at + size + high < samples.length; at += size >> 1) {
    let energy = 0; for (let i = 0; i < size; i++) energy += samples[at + i]! * samples[at + i]!;
    if (Math.sqrt(energy / size) < level.threshold * 6) continue;
    // The shortest lag that repeats the wave nearly as well as the best one: the best alone is often two periods, an octave too low.
    const sums = new Float64Array(high + 1); let best = 0;
    for (let lag = low; lag <= high; lag++) { let sum = 0; for (let i = 0; i < size; i++) sum += samples[at + i]! * samples[at + i + lag]!; sums[lag] = sum; if (sum > best) best = sum; }
    if (best <= 0.5 * energy) continue;
    for (let lag = low; lag <= high; lag++) if (sums[lag]! >= 0.9 * best && sums[lag]! >= (sums[lag + 1] ?? 0)) { found.push(rate / lag); break; }
  }
  if (found.length < 5) return null;
  found.sort((a, b) => a - b); return found[found.length >> 1]!;
}

const plainWord = (word: string): string => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Which words of the recording the clip also said, in order: recording word index to clip word index (the longest run of shared words, gaps allowed). */
export function matchWords(recording: readonly TimedWord[], clip: readonly TimedWord[]): Map<number, number> {
  const a = recording.map((w) => plainWord(w.text)), b = clip.map((w) => plainWord(w.text)), rows = a.length + 1, cols = b.length + 1;
  const table = new Uint16Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i * cols + j] = a[i] && a[i] === b[j] ? table[(i + 1) * cols + j + 1]! + 1 : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!);
  const pairs = new Map<number, number>();
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] && a[i] === b[j]) { pairs.set(i, j); i++; j++; } else if (table[(i + 1) * cols + j]! >= table[i * cols + j + 1]!) i++; else j++;
  }
  return pairs;
}

/** One stretch of the recording (`from` to `to`, seconds) laid into the clip at `at`, played `tempo` times as fast. */
export interface DubPiece { from: number; to: number; at: number; tempo: number }
export interface DubPlan { aligned: boolean; pieces: DubPiece[] }
export interface DubTrack { level: VoiceLevel; words: readonly TimedWord[] | null }
const clamp = (value: number, range: { min: number; max: number }): number => Math.min(range.max, Math.max(range.min, value));

/** Where every stretch of the recording goes. `aligned` is true when the stretches were placed on the clip's own words; false means one stretch laid over the
 *  clip's speech at one pace (the lips will not follow it closely). `clip` is null for a clip with no sound of its own. */
export function planDub(recording: DubTrack, clip: DubTrack | null, clipSeconds: number): DubPlan {
  const runs = speechRuns(recording.level), limit = clipSeconds - 0.04;
  if (!runs.length || limit <= 0.3) return { aligned: false, pieces: [] };
  const words = recording.words, said = clip?.words;
  if (words?.length && said?.length && clip) {
    const pairs = matchWords(words, said);
    // Most of the shorter side must match: a clip too short for the whole line said only its first sentences, and those still line up.
    if (pairs.size >= Math.max(2, Math.ceil(Math.min(words.length, said.length) * 0.6))) {
      // A word belongs to the first stretch that ends after the word starts (the recognizer often starts a word in the pause before it).
      const owner = words.map((word) => { const at = runs.findIndex((run) => run.to > word.start); return at < 0 ? runs.length - 1 : at; });
      const pieces: DubPiece[] = [];
      runs.forEach((run, index) => {
        const mine = words.map((_, i) => i).filter((i) => owner[i] === index), heard = mine.filter((i) => pairs.has(i)).map((i) => pairs.get(i)!);
        // A stretch the clip never said (a line the clip was too short for) is left out: the voice says what the picture's mouth says.
        if (!heard.length || heard.length * 2 < mine.length) return;
        const first = said[heard[0]!]!, last = said[heard[heard.length - 1]!]!;
        const start = firstLoud(clip.level, first.start, Math.max(first.end, first.start + 0.4)) ?? first.start;
        const end = lastLoud(clip.level, start + 0.1, Math.max(last.end, start + 0.2)) ?? Math.max(last.end, start + 0.2);
        pieces.push({ from: run.from, to: run.to, at: start, tempo: clamp((run.to - run.from) / Math.max(0.2, end - start), DUB_TEMPO) });
      });
      if (pieces.length) return { aligned: true, pieces: settle(pieces, limit, DUB_TEMPO.max) };
    }
  }
  // No word times to go by: the whole recording, pauses and all, over the clip's stretch of speech.
  const from = runs[0]!.from, to = runs[runs.length - 1]!.to, length = to - from, heard = clip ? speechRuns(clip.level) : [];
  const start = heard.length ? heard[0]!.from : Math.min(0.1, limit), end = heard.length ? Math.min(limit, heard[heard.length - 1]!.to) : limit;
  const piece: DubPiece = { from, to, at: start, tempo: clamp(length / Math.max(0.2, end - start), PLAIN_TEMPO) };
  if (piece.at + length / piece.tempo > limit) piece.at = Math.max(0.05, limit - length / piece.tempo);
  return { aligned: false, pieces: settle([piece], limit, PLAIN_TEMPO.max) };
}
/** Keeps the stretches from running into each other or past the end of the clip: a stretch that would is sped up (to `fastest` at most), and the last one is cut. */
function settle(pieces: DubPiece[], limit: number, fastest: number): DubPiece[] {
  const out: DubPiece[] = [];
  for (let index = 0; index < pieces.length; index++) {
    const piece = { ...pieces[index]! }, before = out[out.length - 1];
    if (before) piece.at = Math.max(piece.at, before.at + (before.to - before.from) / before.tempo + 0.04);
    const room = (pieces[index + 1] ? Math.min(limit, pieces[index + 1]!.at - 0.04) : limit) - piece.at;
    if (room <= 0.1) break;
    if ((piece.to - piece.from) / piece.tempo > room) piece.tempo = Math.min(fastest, (piece.to - piece.from) / room);
    if (piece.at + (piece.to - piece.from) / piece.tempo > limit) piece.to = piece.from + (limit - piece.at) * piece.tempo;
    out.push(piece);
  }
  return out;
}

export interface FitVoiceInput {
  /** The clean recording (WAV, MP3 or M4A). */
  recording: string;
  /** The rendered clip: its own sound is what the recording is paced to. */
  clip: string; clipHasSound: boolean; clipSeconds: number;
  /** Where the fitted voice is written: a 48 kHz two-channel WAV, a little shorter than the clip. */
  out: string; workDir: string; ffmpeg: string; run: Runner; signal?: AbortSignal;
  /** The recognizer: word times for a 16 kHz mono voice, or null when it cannot say. */
  words?: (samples: Float32Array) => Promise<TimedWord[] | null>;
}
export type FitVoiceResult = { ok: true; aligned: boolean; pieces: number } | { ok: false };

const quiet = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
export async function fitVoice(input: FitVoiceInput): Promise<FitVoiceResult> {
  const temp = (name: string) => join(input.workDir, `voicefit-${name}`), options = { ...(input.signal ? { signal: input.signal } : {}) };
  const made: string[] = [];
  const ffmpeg = async (args: string[], out: string): Promise<boolean> => { made.push(out); return (await input.run([input.ffmpeg, ...quiet, ...args, out], options)).code === 0; };
  const heard = async (file: string, name: string): Promise<DubTrack | null> => {
    const wav = temp(name);
    if (!(await ffmpeg(["-i", file, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"], wav))) return null;
    const { samples, sampleRate } = decodeMouthWave(new Uint8Array(readFileSync(wav)));
    let words: TimedWord[] | null = null; try { words = input.words ? await input.words(samples) : null; } catch { words = null; }
    return { level: voiceLevel(samples, sampleRate), words };
  };
  try {
    const recording = await heard(input.recording, "recording.wav"); if (!recording) return { ok: false };
    const clip = input.clipHasSound ? await heard(input.clip, "clip.wav") : null;
    const plan = planDub(recording, clip, input.clipSeconds); if (!plan.pieces.length) return { ok: false };
    // Each stretch is cut out (a few milliseconds of fade at both ends), then paced. The pace is its own step: ffmpeg loses a delay placed after `atempo`.
    const parts: string[] = [];
    for (const [index, piece] of plan.pieces.entries()) {
      const from = Math.max(0, piece.from - 0.01), length = piece.to + 0.03 - from, part = temp(`piece-${index}.wav`);
      const filter = `atrim=start=${from.toFixed(3)}:duration=${length.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:d=0.006,afade=t=out:st=${Math.max(0, length - 0.012).toFixed(3)}:d=0.012,aresample=48000${Math.abs(piece.tempo - 1) > 0.005 ? `,atempo=${piece.tempo.toFixed(4)}` : ""}`;
      if (!(await ffmpeg(["-i", input.recording, "-vn", "-af", filter, "-ac", "1", "-c:a", "pcm_s16le"], part))) return { ok: false };
      parts.push(part);
    }
    // The voice ends a moment before the picture does: the mouth tool refuses a voice as long as its footage.
    const seconds = (Math.floor((input.clipSeconds - 0.021) * 100) / 100).toFixed(2), mixed = temp("mixed.wav");
    const delayed = plan.pieces.map((piece, index) => `[${index}]adelay=${Math.max(0, Math.round((piece.at - 0.01) * 1000))}:all=1[a${index}]`);
    const joined = `${plan.pieces.map((_, index) => `[a${index}]`).join("")}${plan.pieces.length > 1 ? `amix=inputs=${plan.pieces.length}:normalize=0:dropout_transition=0,` : "anull,"}apad=whole_dur=${seconds},atrim=0:${seconds}[m]`;
    if (!(await ffmpeg([...parts.flatMap((part) => ["-i", part]), "-filter_complex", [...delayed, joined].join(";"), "-map", "[m]", "-ac", "1", "-c:a", "pcm_s16le"], mixed))) return { ok: false };
    // A light, even level: one gain for the whole line (measured, never a moving one), then a limiter for the odd peak. One channel measures 3 LU under the
    // same voice on two.
    const measured = await input.run([input.ffmpeg, "-hide_banner", "-nostdin", "-i", mixed, "-af", "ebur128", "-f", "null", "-"], options);
    const readings = [...measured.stderr.matchAll(/\bI:\s+(-?\d+(?:\.\d+)?) LUFS/g)], loudness = readings.length ? Number(readings[readings.length - 1]![1]) : Number.NaN;
    const gain = Number.isFinite(loudness) && loudness > -60 ? Math.min(12, Math.max(-12, VOICE_LOUDNESS.lufs - 3 - loudness)) : 0;
    if (!(await ffmpeg(["-i", mixed, "-af", `volume=${gain.toFixed(2)}dB,alimiter=limit=${VOICE_LOUDNESS.peak}:level=false,pan=stereo|c0=c0|c1=c0`, "-ar", "48000", "-c:a", "pcm_s16le"], input.out))) return { ok: false };
    return { ok: true, aligned: plan.aligned, pieces: plan.pieces.length };
  } catch { return { ok: false }; }
  finally { for (const file of made) if (file !== input.out) rmSync(file, { force: true }); }
}
