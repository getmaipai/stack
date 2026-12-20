import { rms } from "@/speech/audio";

export type VocalEffort = "whisper" | "raised" | "soft" | "normal" | "unknown";

/** Provisional mirror of the HUM-40 VoiceTone contract in commons spec. */
export function vocalEffort(pcm: Float32Array, sampleRate: number): VocalEffort {
  if (pcm.length < sampleRate * 0.5 || !Number.isFinite(sampleRate) || sampleRate <= 0) return "unknown";
  const frame = Math.max(1, Math.round(sampleRate * 0.025)), hop = Math.max(1, Math.round(sampleRate * 0.01));
  const pitches: number[] = [];
  let voiced = 0, active = 0, energy = 0, count = 0, lowEnergy = 0, highEnergy = 0;
  for (let start = 0; start + frame <= pcm.length; start += hop) {
    let e = 0;
    for (let i = 0; i < frame; i++) e += pcm[start + i]! ** 2;
    const level = Math.sqrt(e / frame);
    if (level < 0.001) continue;
    active++; energy += e; count += frame;
    for (const freq of [100, 250, 500, 1000, 2000, 3000, 4000, 5000]) {
      let re = 0, im = 0;
      for (let i = 0; i < frame; i++) {
        const angle = 2 * Math.PI * freq * i / sampleRate;
        re += pcm[start + i]! * Math.cos(angle); im -= pcm[start + i]! * Math.sin(angle);
      }
      const power = re * re + im * im;
      if (freq >= 2000) highEnergy += power; else if (freq <= 1000 && freq >= 100) lowEnergy += power;
    }
    let best = 0, bestLag = 0;
    for (let lag = Math.floor(sampleRate / 400); lag <= Math.min(Math.floor(sampleRate / 75), frame - 1); lag++) {
      let cross = 0, a = 0, b = 0;
      for (let i = lag; i < frame; i++) { const x = pcm[start + i]!, y = pcm[start + i - lag]!; cross += x * y; a += x * x; b += y * y; }
      const corr = cross / Math.sqrt((a * b) || 1);
      if (corr > best) { best = corr; bestLag = lag; }
    }
    if (best > 0.45 && bestLag) { voiced++; pitches.push(sampleRate / bestLag); }
  }
  if (!active) return "unknown";
  if (voiced / active < 0.2) return "whisper";
  pitches.sort((a, b) => a - b);
  const medianPitch = pitches[Math.floor(pitches.length / 2)] ?? 0;
  const tilt = 10 * Math.log10((highEnergy || 1e-12) / (lowEnergy || 1e-12));
  if (tilt > -8 && medianPitch > 220) return "raised";
  if (20 * Math.log10(Math.sqrt(energy / (count || 1))) < -40) return "soft";
  return "normal";
}
