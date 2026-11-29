// The SponsorSieve candidate step inside the segments job. Synthetic transcript, scripted part, chat model and audio decoder:
// nothing is downloaded and no real episode text is used.
import { describe, expect, it, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@/db";
import { mediaSegments } from "@/db/schema";
import { resetSegmentDepsForTests, runSegmentsForTests, setSegmentDepsForTests } from "./service";
import { setRoots, __resetRootsForTests } from "@/media/paths";
import type { Job } from "@/lib/jobs";
import { setMediaDepsForTests, resetMediaDepsForTests } from "@/media/jobs";
import type { SponsorSieve } from "../detect/sponsorSieveEngine";
import type { SieveSpan } from "../detect/sponsorSieve";

beforeAll(async () => { await import("@/app"); });
beforeEach(() => { resetSegmentDepsForTests(); resetMediaDepsForTests(); setMediaDepsForTests({ toolbox: { path: async () => "stub" } as never }); db.delete(mediaSegments).run(); });

let counter = 0;
const job = (input: Record<string, unknown>) => ({ id: "sieve-test", kind: "media.segments", role: null, state: "running", createdAt: new Date().toISOString(), input } as unknown as Job);
// 40 lines of 15 s (600 s). Lines 8 to 15 (120 to 240 s) are the "ad"; the sponsor words are only there when `withWords` is set.
const transcript = (withWords: boolean) => ({ language: "en", vocabulary_applied: false, segments: Array.from({ length: 40 }, (_, i) => ({ start: i * 15, end: (i + 1) * 15, words: [], text: i === 8 && withWords ? "This part is brought to you by Example Mattress, use promo code SLEEP." : i >= 8 && i <= 15 ? `buy the mattress today line ${i}` : `ordinary talk about gardens line ${i}` })) });
const part = (spans: SieveSpan[], calls: { n: number } = { n: 0 }): (() => Promise<SponsorSieve | null>) => async () => ({ spans: async () => { calls.n++; return spans; } });
const AD: SieveSpan = { startSec: 120, endSec: 240, score: 0.95, kind: "ad" };
const base = () => ({ probe: async () => ({ duration_s: 600, has_audio: true } as never), transcribe: async () => transcript(true) as never, decodePcm: async () => new Int16Array(16000 * 600).fill(5), fetch: async () => new Uint8Array(Buffer.from(`episode ${counter++}`)) });
const run = (over: Record<string, unknown> = {}) => runSegmentsForTests(job({ url: `https://example.test/${counter}.mp3`, ...over }), new AbortController().signal, () => {});
const confirm = async () => '{"ad":true,"startLine":5,"endLine":12}'; // the prompt shows 4 context lines, then the 8 marked ones: 5 to 12

describe("segments job with the SponsorSieve part", () => {
  it("falls back to the rules and the windowed model when the part is not installed", async () => {
    let detectCalls = 0;
    setSegmentDepsForTests({ ...base(), sponsorSieve: async () => null, detect: async () => { detectCalls++; return [{ startSec: 120, endSec: 240, kind: "ad", confidence: 0.9, source: "llm" }] as never; }, chat: async () => "[]" });
    const record = await run();
    expect(detectCalls).toBe(1);
    expect(record.segments.some((s) => s.startSec === 120 && s.endSec === 240)).toBe(true);
  });
  it("falls back, without failing, when the part throws", async () => {
    let detectCalls = 0;
    setSegmentDepsForTests({ ...base(), sponsorSieve: async () => ({ spans: async () => { throw new Error("model crashed"); } }), detect: async () => { detectCalls++; return []; }, chat: async () => "[]" });
    await run();
    expect(detectCalls).toBe(1);
  });
  it("a high score with a rule span over it is auto, and the model's confirmation is recorded", async () => {
    const calls = { n: 0 }; let detectCalls = 0;
    setSegmentDepsForTests({ ...base(), sponsorSieve: part([AD], calls), detect: async () => { detectCalls++; return []; }, chat: confirm });
    const record = await run();
    expect(calls.n).toBe(1); expect(detectCalls).toBe(0);
    const ad = record.segments.find((s) => s.kind === "ad")!;
    expect([ad.startSec, ad.endSec, ad.status]).toEqual([120, 240, "auto"]);
    expect(ad.sources).toEqual(["text-pattern", "llm"]);
  });
  it("a high score alone, with no rule and no silence, is held", async () => {
    setSegmentDepsForTests({ ...base(), transcribe: async () => transcript(false) as never, sponsorSieve: part([AD]), chat: confirm });
    const record = await run();
    expect(record.segments.filter((s) => s.kind === "ad").map((s) => [s.startSec, s.endSec, s.status])).toEqual([[120, 240, "held"]]);
  });
  it("a high score with digital silence at both edges is auto even with no sponsor words", async () => {
    const pcm = new Int16Array(16000 * 600).fill(5);
    pcm.fill(0, 16000 * 119, 16000 * 120.5); pcm.fill(0, 16000 * 239, 16000 * 241);
    setSegmentDepsForTests({ ...base(), transcribe: async () => transcript(false) as never, decodePcm: async () => pcm, sponsorSieve: part([AD]), chat: confirm });
    const record = await run();
    const ad = record.segments.find((s) => s.kind === "ad")!;
    expect(ad.status).toBe("auto");
    expect(ad.startSec).toBeGreaterThanOrEqual(119); expect(ad.startSec).toBeLessThanOrEqual(120.5);
  });
  it("the verifier cannot widen a span", async () => {
    setSegmentDepsForTests({ ...base(), sponsorSieve: part([AD]), chat: async () => '{"ad":true,"startLine":1,"endLine":20}' });
    const ad = (await run()).segments.find((s) => s.kind === "ad")!;
    expect([ad.startSec, ad.endSec]).toEqual([120, 240]);
  });
  it("a trim shortens the span", async () => {
    setSegmentDepsForTests({ ...base(), sponsorSieve: part([AD]), chat: async () => '{"ad":true,"startLine":6,"endLine":11}' });
    const ad = (await run()).segments.find((s) => s.kind === "ad")!;
    expect([ad.startSec, ad.endSec]).toEqual([135, 225]);
  });
  it("a model that says not an ad holds the span; a model that is down changes nothing", async () => {
    setSegmentDepsForTests({ ...base(), sponsorSieve: part([AD]), chat: async () => '{"ad":false}' });
    expect((await run()).segments.find((s) => s.kind === "ad")!.status).toBe("held");
    setSegmentDepsForTests({ ...base(), sponsorSieve: part([AD]), chat: async () => { throw new Error("connection refused"); } });
    expect((await run()).segments.find((s) => s.kind === "ad")!.status).toBe("auto");
  });
  it("a span only the model could have found never appears: the windowed model is not asked", async () => {
    let detectCalls = 0;
    setSegmentDepsForTests({ ...base(), transcribe: async () => transcript(false) as never, sponsorSieve: part([]), detect: async () => { detectCalls++; return [{ startSec: 300, endSec: 400, kind: "ad", confidence: 0.99, source: "llm" }] as never; }, chat: confirm });
    const record = await run();
    expect(detectCalls).toBe(0);
    expect(record.segments.filter((s) => s.kind === "ad")).toEqual([]);
  });
  it("alignment cuts stay exact when a clean copy exists: the part is not used and no model moves the edges", async () => {
    const root = mkdtempSync(join(tmpdir(), "segments-sieve-")); const media = join(root, "stitched.mp3"), ref = join(root, "clean.mp3");
    writeFileSync(media, "stitched"); writeFileSync(ref, "clean"); setRoots({ read: [root] });
    let sieveCalls = 0;
    setSegmentDepsForTests({ ...base(), decodeFeatures: async () => ({}), align: (() => ({ inserted: [{ startSec: 120, endSec: 240, confidence: 0.99 }] })) as never,
      sponsorSieve: async () => { sieveCalls++; return { spans: async () => [AD] }; }, detect: async () => [{ startSec: 100, endSec: 260, kind: "ad", confidence: 0.99, source: "text-pattern+llm" }] as never, chat: async () => '{"ad":true,"startLine":6,"endLine":11}' });
    const record = await runSegmentsForTests(job({ path: media, referencePath: ref }), new AbortController().signal, () => {});
    expect(sieveCalls).toBe(0);
    const cut = record.segments.find((s) => s.source === "alignment")!;
    expect([cut.startSec, cut.endSec, cut.status]).toEqual([120, 240, "auto"]);
    __resetRootsForTests(); rmSync(root, { recursive: true, force: true });
  });
});
