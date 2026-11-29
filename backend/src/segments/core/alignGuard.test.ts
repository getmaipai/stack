import { describe, expect, test } from "bun:test";
import type { MediaSegment as MediaSegmentT } from "@maipai/spec/media/ts/segments";
import { guardSegments } from "./alignGuard";
import { applyDecisions } from "./validate";

let n = 0;
const seg = (startSec: number, endSec: number, over: Partial<MediaSegmentT> = {}): MediaSegmentT => ({ id: `g${n++}`, kind: "ad", startSec, endSec, confidence: 0.9, source: "llm", sources: ["llm"], status: "auto", ...over });
const aligned = (a: number, b: number) => seg(a, b, { source: "alignment", sources: ["alignment"] });

describe("guardSegments", () => {
  test("a rule span cannot widen an alignment cut: only the part outside survives, held", () => {
    const out = guardSegments([aligned(2924, 3119), seg(2895, 3015, { source: "text-pattern", sources: ["text-pattern"], confidence: 0.66 })]);
    const rest = out.filter((s) => s.source === "text-pattern");
    expect(rest.map((s) => [s.startSec, s.endSec, s.status])).toEqual([[2895, 2924, "held"]]);
    expect(out.find((s) => s.source === "alignment")!.endSec).toBe(3119);
  });
  test("a model overrun into ordinary talk is cut back; a short remainder is dropped", () => {
    const out = guardSegments([aligned(2940, 3120), seg(2940, 3225), seg(0, 5)]);
    expect(out.filter((s) => s.source === "llm").map((s) => [s.startSec, s.endSec])).toEqual([[0, 5], [3120, 3225]]);
    expect(guardSegments([aligned(100, 200), seg(100, 205)]).filter((s) => s.source === "llm")).toEqual([]);
  });
  test("a model-only span is capped below auto, a model span a rule agreed with is not", () => {
    const [modelOnly] = guardSegments([seg(500, 560)]);
    expect(modelOnly!.confidence).toBeLessThan(0.8);
    const [agreed] = guardSegments([seg(500, 560, { sources: ["text-pattern", "llm"], confidence: 0.95 })]);
    expect(agreed!.confidence).toBe(0.95);
  });
  test("spans away from alignment pass through untouched", () => {
    const out = guardSegments([aligned(0, 154), seg(1000, 1060, { source: "text-pattern", sources: ["text-pattern"], confidence: 0.7 })]);
    expect(out.length).toBe(2); expect(out[1]!.endSec).toBe(1060);
  });
  test("through normalisation a held remainder beside an alignment cut does not merge into it", () => {
    const out = applyDecisions(guardSegments([aligned(120, 240), seg(100, 260, { source: "text-pattern", sources: ["text-pattern"], confidence: 0.7 })]), 600);
    expect(out.find((s) => s.source === "alignment")).toMatchObject({ startSec: 120, endSec: 240, status: "auto" });
    expect(out.filter((s) => s.source !== "alignment").map((s) => [s.startSec, s.endSec, s.status])).toEqual([[100, 120, "held"], [240, 260, "held"]]);
  });
});
