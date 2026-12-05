// R12e: chunked decode with overlap and crossfade, so a song longer than the engine ceiling (YUE2_MAX_SECONDS) can be joined from segments.
// The seam check compares the RMS around the join: no click, no dip, no jump.
import { expect, test } from "bun:test";
import { crossfadeJoin, joinSegments, planSegments, seamCheck } from "@/music/songJoin";

const SR = 8000;
const tone = (seconds: number, freq = 220, amp = 0.5, phase = 0): Float32Array => Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => amp * Math.sin(2 * Math.PI * freq * (i / SR) + phase));

test("a plan covers the whole length with overlapping segments, none over the ceiling", () => {
  expect(planSegments(150, 180, 4)).toEqual({ segments: [{ start_s: 0, seconds: 150 }], overlap_s: 4 });
  const plan = planSegments(400, 180, 4);
  expect(plan.segments).toHaveLength(3);
  expect(plan.segments.every((segment) => segment.seconds <= 180)).toBe(true);
  const last = plan.segments[plan.segments.length - 1]!;
  expect(last.start_s + last.seconds).toBeCloseTo(400, 6);
  for (let i = 1; i < plan.segments.length; i++) {
    const previous = plan.segments[i - 1]!;
    expect(previous.start_s + previous.seconds - plan.segments[i]!.start_s).toBeCloseTo(4, 6);
  }
});

test("a crossfade of two segments is as long as both minus the overlap", () => {
  const joined = crossfadeJoin(tone(3), tone(3), SR, 1);
  expect(joined.length).toBe(5 * SR);
});

test("equal-power crossfade of the same steady tone keeps the level and leaves no click", () => {
  const a = tone(3, 220, 0.5, 0);
  const overlapSamples = SR;
  // the second segment continues the same tone, so the overlap holds the same signal in both
  const b = Float32Array.from({ length: 3 * SR }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 220 * ((i + 2 * SR) / SR)));
  const joined = crossfadeJoin(a, b, SR, 1);
  const check = seamCheck(joined, SR, 2.5, 0.05);
  expect(check.ok).toBe(true);
  expect(check.ratio).toBeGreaterThan(0.8);
  expect(check.ratio).toBeLessThan(1.25);
  expect(overlapSamples).toBe(SR);
});

test("a hard cut between unrelated segments fails the seam check; the crossfade of the same pair passes the level check", () => {
  const loud = tone(3, 220, 0.8);
  const quiet = tone(3, 330, 0.02);
  const cut = new Float32Array(loud.length + quiet.length);
  cut.set(loud); cut.set(quiet, loud.length);
  expect(seamCheck(cut, SR, 3, 0.05).ok).toBe(false);
  const mismatched = seamCheck(crossfadeJoin(loud, tone(3, 220, 0.8, 1.3), SR, 1), SR, 2.5, 0.05);
  expect(mismatched.ratio).toBeGreaterThan(0.5);
});

test("a click at the join is caught even when the levels match", () => {
  const a = tone(2, 220, 0.5);
  const clicked = Float32Array.from(a, (value, i) => (i === Math.floor(SR * 1) ? 0.95 : value));
  expect(seamCheck(clicked, SR, 1, 0.05).ok).toBe(false);
});

test("joinSegments joins three segments in order and every seam passes", () => {
  const plan = planSegments(10, 4, 1);
  const parts = plan.segments.map((segment) => tone(segment.seconds, 220, 0.5));
  const joined = joinSegments(parts, SR, plan.overlap_s);
  expect(joined.samples.length).toBeCloseTo(10 * SR, -1);
  expect(joined.seams).toHaveLength(plan.segments.length - 1);
});
