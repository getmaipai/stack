import type { MediaSegment as MediaSegmentT } from "@maipai/spec/media/ts/segments";
import { AUTO_CONFIDENCE } from "./validate";

/** A leftover piece of a rule or model span shorter than this is dropped, not kept for review. */
export const GUARD_MIN_REMAINDER_SEC = 10;
const BELOW_AUTO = AUTO_CONFIDENCE - 0.01;

/**
 * Audio alignment against a clean copy is exact, so nothing else may widen its cut. A rule or model span that overlaps an
 * alignment span keeps only the part outside it (and is held for review); a remainder shorter than GUARD_MIN_REMAINDER_SEC is dropped.
 * A span that only the model found never cuts by itself: its confidence is capped below the auto threshold, so it is held for review.
 */
export function guardSegments(all: readonly MediaSegmentT[]): MediaSegmentT[] {
  const aligned = all.filter((s) => s.source === "alignment").sort((a, b) => a.startSec - b.startSec);
  const out: MediaSegmentT[] = [...aligned];
  for (const s of all) {
    if (s.source === "alignment") continue;
    const capped: MediaSegmentT = s.source === "llm" && !(s.sources ?? []).includes("text-pattern") && s.confidence >= AUTO_CONFIDENCE ? { ...s, confidence: BELOW_AUTO } : s;
    let pieces: Array<{ startSec: number; endSec: number }> = [{ startSec: s.startSec, endSec: s.endSec }];
    let touched = false;
    for (const a of aligned) {
      const next: typeof pieces = [];
      for (const p of pieces) {
        if (a.endSec <= p.startSec || a.startSec >= p.endSec) { next.push(p); continue; }
        touched = true;
        if (p.startSec < a.startSec) next.push({ startSec: p.startSec, endSec: a.startSec });
        if (p.endSec > a.endSec) next.push({ startSec: a.endSec, endSec: p.endSec });
      }
      pieces = next;
    }
    if (!touched) { out.push(capped); continue; }
    pieces.filter((p) => p.endSec - p.startSec >= GUARD_MIN_REMAINDER_SEC).forEach((p, i) => out.push({ ...capped, id: `${s.id}-r${i}`, startSec: p.startSec, endSec: p.endSec, status: "held", confidence: Math.min(capped.confidence, BELOW_AUTO) }));
  }
  return out.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
}
