// SponsorSieve (Boazcohen/sponsorsieve, Apache-2.0, ModernBERT-base fine-tune): tags each token of a transcript as content,
// ad or self-promo. This file is the model-free part: windowing, probability averaging and span building, reproduced from the
// published reference (read, not vendored). The model itself is injected as `infer`, so tests run with a scripted one.
import type { BpeTokenizer } from "./bpeTokenizer";
import type { TranscriptSegment } from "./transcript";

export const SIEVE_WINDOW = 1024;
export const SIEVE_STRIDE = 512;
export const SIEVE_CLS = 50281;
export const SIEVE_SEP = 50282;
export const SIEVE_THRESHOLD = 0.5;
export const SIEVE_MAX_GAP_SEC = 8;
export const SIEVE_MIN_SPAN_SEC = 20;

export interface SieveSpan { startSec: number; endSec: number; score: number; kind: "ad" | "self_promo" }

/** Per-token class logits [content, ad, self_promo] for one window of ids that already carries [CLS] and [SEP]. */
export type SieveInfer = (windowIds: number[]) => Promise<Float64Array[]>;

export function windowStarts(n: number, size: number, stride: number): number[] {
  if (n <= size) return [0];
  const starts: number[] = [];
  for (let s = 0; s < n - size; s += stride) starts.push(s);
  starts.push(n - size);
  return starts;
}

function softmax(row: Float64Array): number[] {
  let max = -Infinity;
  for (const v of row) if (v > max) max = v;
  const e = Array.from(row, (v) => Math.exp(v - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / sum);
}

/** One [P(content), P(ad), P(self_promo)] per segment, averaged over every token and every window that covers it. */
export async function segmentProbabilities(segments: readonly TranscriptSegment[], tokenizer: Pick<BpeTokenizer, "encode">, infer: SieveInfer): Promise<number[][]> {
  const ids: number[] = [];
  const owner: number[] = [];
  segments.forEach((s, i) => { const t = tokenizer.encode(" " + s.text.trim()); for (const id of t) { ids.push(id); owner.push(i); } });
  if (!ids.length) return segments.map(() => [1, 0, 0]);
  const body = SIEVE_WINDOW - 2;
  const sums = ids.map(() => [0, 0, 0]);
  const counts = ids.map(() => 0);
  for (const s of windowStarts(ids.length, body, SIEVE_STRIDE)) {
    const slice = ids.slice(s, s + body);
    const logits = await infer([SIEVE_CLS, ...slice, SIEVE_SEP]);
    for (let k = 0; k < slice.length; k++) {
      const p = softmax(logits[k + 1]!);
      const row = sums[s + k]!;
      row[0]! += p[0]!; row[1]! += p[1]!; row[2]! += p[2]!;
      counts[s + k]! += 1;
    }
  }
  const segSums = segments.map(() => [0, 0, 0]);
  const segCounts = segments.map(() => 0);
  owner.forEach((seg, t) => {
    const c = counts[t]!;
    if (!c) return;
    const row = segSums[seg]!;
    for (let j = 0; j < 3; j++) row[j]! += sums[t]![j]! / c;
    segCounts[seg]! += 1;
  });
  return segSums.map((row, i) => segCounts[i] ? row.map((v) => v / segCounts[i]!) : [1, 0, 0]);
}

/** Group consecutive ad-like segments into spans (the reference's smoothing, gap merge and minimum length). */
export function probabilitiesToSpans(segments: readonly TranscriptSegment[], probs: readonly number[], kind: SieveSpan["kind"], opts: { threshold?: number; maxGapSec?: number; minSpanSec?: number } = {}): SieveSpan[] {
  const threshold = opts.threshold ?? SIEVE_THRESHOLD;
  const maxGap = opts.maxGapSec ?? SIEVE_MAX_GAP_SEC;
  const minSpan = opts.minSpanSec ?? SIEVE_MIN_SPAN_SEC;
  const n = probs.length;
  const smooth = probs.map((_, i) => { const lo = Math.max(0, i - 1), hi = Math.min(n, i + 2); let sum = 0; for (let j = lo; j < hi; j++) sum += probs[j]!; return sum / (hi - lo); });
  const spans: Array<{ start: number; end: number; ps: number[] }> = [];
  segments.forEach((seg, i) => {
    const flag = smooth[i]! >= threshold || (probs[i]! >= threshold && smooth[i]! >= threshold * 0.75);
    if (!flag) return;
    const last = spans[spans.length - 1];
    if (last && seg.startSec - last.end <= maxGap) { last.end = seg.endSec; last.ps.push(probs[i]!); }
    else spans.push({ start: seg.startSec, end: seg.endSec, ps: [probs[i]!] });
  });
  return spans.filter((s) => s.end - s.start >= minSpan).map((s) => ({ startSec: s.start, endSec: s.end, score: s.ps.reduce((a, b) => a + b, 0) / s.ps.length, kind }));
}

/** Ad and self-promo spans for a transcript, sorted by start. */
export async function findSieveSpans(segments: readonly TranscriptSegment[], tokenizer: Pick<BpeTokenizer, "encode">, infer: SieveInfer): Promise<SieveSpan[]> {
  if (!segments.length) return [];
  const probs = await segmentProbabilities(segments, tokenizer, infer);
  return [...probabilitiesToSpans(segments, probs.map((p) => p[1]!), "ad"), ...probabilitiesToSpans(segments, probs.map((p) => p[2]!), "self_promo")].sort((a, b) => a.startSec - b.startSec);
}
