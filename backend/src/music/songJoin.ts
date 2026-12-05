// R12e: songs longer than the engine ceiling (YUE2_MAX_SECONDS) from segments with overlap and an equal-power crossfade, and the seam check that proves a join.
// Pure sample math on mono Float32 arrays; no engine, no file. yue-synth makes a whole song per run and cannot continue one, so nothing calls this on a live
// request yet (see data-scratch/away-log.md, 2026-12-05): the wiring needs an engine that can continue from the end of a segment, or a listening test that
// accepts independent segments.

export interface SegmentPlan { segments: Array<{ start_s: number; seconds: number }>; overlap_s: number }

/** The segments that cover `totalSeconds` when none may be longer than `ceiling`, each overlapping the one before it by `overlap`. One segment when it already fits. */
export function planSegments(totalSeconds: number, ceiling: number, overlap: number): SegmentPlan {
  if (!(ceiling > overlap && overlap >= 0)) throw new Error("The ceiling must be longer than the overlap.");
  if (totalSeconds <= ceiling) return { segments: [{ start_s: 0, seconds: totalSeconds }], overlap_s: overlap };
  const count = Math.ceil((totalSeconds - overlap) / (ceiling - overlap));
  const seconds = (totalSeconds + (count - 1) * overlap) / count;
  return { segments: Array.from({ length: count }, (_, i) => ({ start_s: i * (seconds - overlap), seconds })), overlap_s: overlap };
}

/** Joins `b` onto the end of `a`, the last `overlapSeconds` of `a` fading out as the first of `b` fades in (equal power: cosine out, sine in). */
export function crossfadeJoin(a: Float32Array, b: Float32Array, sampleRate: number, overlapSeconds: number): Float32Array {
  const n = Math.min(Math.round(overlapSeconds * sampleRate), a.length, b.length);
  const out = new Float32Array(a.length + b.length - n);
  out.set(a.subarray(0, a.length - n));
  for (let k = 0; k < n; k++) {
    const t = n > 1 ? (Math.PI / 2) * (k / (n - 1)) : Math.PI / 4;
    out[a.length - n + k] = a[a.length - n + k]! * Math.cos(t) + b[k]! * Math.sin(t);
  }
  out.set(b.subarray(n), a.length);
  return out;
}

export interface SeamReport { at_s: number; before_rms: number; after_rms: number; /** after over before; 1 is a level join. */ ratio: number; step: number; reference_step: number; ok: boolean }
const rms = (samples: Float32Array, from: number, to: number): number => {
  const start = Math.max(0, from); const end = Math.min(samples.length, to);
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i]! * samples[i]!;
  return end > start ? Math.sqrt(sum / (end - start)) : 0;
};
/** Compares the loudness just before and just after a join (a window each side) and the largest sample-to-sample step at the join with the largest elsewhere around it.
 * A clean seam is level within 3 dB and has no step bigger than 1.5 times the signal's own. */
export function seamCheck(samples: Float32Array, sampleRate: number, atSeconds: number, windowSeconds = 0.05): SeamReport {
  const center = Math.round(atSeconds * sampleRate);
  const w = Math.round(windowSeconds * sampleRate);
  const before = rms(samples, center - w, center);
  const after = rms(samples, center, center + w);
  const ratio = before === 0 ? (after === 0 ? 1 : Infinity) : after / before;
  const guard = Math.max(1, Math.round(0.002 * sampleRate));
  let step = 0; let reference = 0;
  for (let i = Math.max(1, center - 2 * w); i < Math.min(samples.length, center + 2 * w); i++) {
    const jump = Math.abs(samples[i]! - samples[i - 1]!);
    if (Math.abs(i - center) <= guard) step = Math.max(step, jump); else reference = Math.max(reference, jump);
  }
  const ok = ratio >= 0.707 && ratio <= 1.414 && step <= 1.5 * reference;
  return { at_s: atSeconds, before_rms: before, after_rms: after, ratio, step, reference_step: reference, ok };
}

/** Joins the segments in order and checks every seam (the middle of each overlap). */
export function joinSegments(parts: Float32Array[], sampleRate: number, overlapSeconds: number): { samples: Float32Array; seams: SeamReport[] } {
  if (parts.length === 0) throw new Error("No segments to join.");
  let samples = parts[0]!;
  const seams: SeamReport[] = [];
  const n = Math.round(overlapSeconds * sampleRate);
  for (let i = 1; i < parts.length; i++) {
    const overlapStart = samples.length - n;
    samples = crossfadeJoin(samples, parts[i]!, sampleRate, overlapSeconds);
    seams.push(seamCheck(samples, sampleRate, (overlapStart + n / 2) / sampleRate));
  }
  return { samples, seams };
}
