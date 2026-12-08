import { readFileSync, rmSync } from "@/lib/fs";
import { join } from "node:path";
import type { Runner } from "./run";

/**
 * Estimate onsets from fixed 10 ms RMS energy windows. A beat is a local
 * energy peak above the adaptive floor; this is intentionally an onset list,
 * not a musical-tempo or downbeat estimator.
 */
export function onsetTimesFromEnvelope(samples: ArrayLike<number>, sampleRate: number, windowMs = 10): number[] {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError("sampleRate and windowMs must be positive");
  const window = Math.max(1, Math.round(sampleRate * windowMs / 1000));
  const energy: number[] = [];
  for (let start = 0; start < samples.length; start += window) {
    let sum = 0, count = Math.min(window, samples.length - start);
    for (let i = start; i < start + count; i++) sum += samples[i]! * samples[i]!;
    energy.push(Math.sqrt(sum / count));
  }
  if (!energy.length) return [];
  const sorted = [...energy].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
  const peak = sorted.at(-1) ?? 0;
  const threshold = Math.max(floor * 2.5, peak * 0.08, 1e-5);
  const refractory = Math.max(1, Math.round(0.08 / (windowMs / 1000)));
  const found: number[] = [];
  for (let i = 1; i < energy.length - 1; i++) {
    if (energy[i]! < threshold || energy[i]! <= energy[i - 1]! || energy[i]! < energy[i + 1]!) continue;
    const at = (i * window + window / 2) / sampleRate;
    if (!found.length || at - found.at(-1)! >= 0.12) found.push(Math.round(at * 1000) / 1000);
    else if (energy[i]! > energy[Math.round(found.at(-1)! * sampleRate / window)]!) found[found.length - 1] = Math.round(at * 1000) / 1000;
    i += refractory - 1;
  }
  return found;
}

/** Decode a clip's audio to mono 16 kHz f32le, then find energy onsets. */
export async function detectBeats(audioPath: string, deps: { run: Runner; ffmpeg: string; signal?: AbortSignal; workDir?: string }): Promise<number[]> {
  const raw = join(deps.workDir ?? ".", `beats-${crypto.randomUUID()}.f32le`);
  try {
    const result = await deps.run([deps.ffmpeg, "-hide_banner", "-nostdin", "-y", "-v", "error", "-i", audioPath, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", raw], deps.signal ? { signal: deps.signal } : {});
    if (result.aborted || deps.signal?.aborted) throw new Error("Cancelled.");
    if (result.code !== 0) throw new Error("Audio could not be decoded.");
    const bytes = readFileSync(raw);
    const count = Math.floor(bytes.byteLength / 4);
    const samples = new Float32Array(count);
    for (let i = 0; i < count; i++) samples[i] = bytes.readFloatLE(i * 4);
    return onsetTimesFromEnvelope(samples, 16_000);
  } finally {
    rmSync(raw, { force: true });
  }
}

