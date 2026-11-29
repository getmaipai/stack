// Synthetic transcripts only; the model, the silences and the chat client are scripted. Nothing is downloaded.
import { describe, expect, test } from "bun:test";
import { BpeTokenizer } from "./bpeTokenizer";
import { buildCandidates, sieveCandidates, snapCandidates, verifyCandidates, verifyPrompt, type Candidate } from "./candidates";
import { findSieveSpans, probabilitiesToSpans, windowStarts, type SieveSpan } from "./sponsorSieve";
import type { TranscriptSegment } from "./transcript";

const lines = (count: number, step = 15): TranscriptSegment[] => Array.from({ length: count }, (_, i) => ({ startSec: i * step, endSec: (i + 1) * step, text: `line ${i}` }));
const sieve = (startSec: number, endSec: number, score: number, kind: SieveSpan["kind"] = "ad"): SieveSpan => ({ startSec, endSec, score, kind });
const rule = (startSec: number, endSec: number, score = 0.7) => ({ startSec, endSec, score, reasons: ["promo code"] });
const cand = (over: Partial<Candidate> = {}): Candidate => ({ startSec: 300, endSec: 420, kind: "ad", sieveScore: 0.95, ruleScore: null, reasons: [], silencePair: false, status: "auto", verdict: "unchecked", ...over });

describe("SponsorSieve windowing and spans (model scripted)", () => {
  test("windows cover every token, the last one ending on the last token", () => {
    expect(windowStarts(100, 1022, 512)).toEqual([0]);
    expect(windowStarts(3000, 1022, 512)).toEqual([0, 512, 1024, 1536, 1978]);
  });
  test("a scripted model that calls lines 4 to 9 an ad gives one span; short spans are dropped, close ones merge", async () => {
    const segs = lines(20);
    const tokenizer = { encode: (text: string) => [Number(text.trim().split(" ")[1]) + 100] }; // one token per line, id = line + 100
    const infer = async (ids: number[]) => ids.map((id) => { const line = id - 100; return Float64Array.from(line >= 4 && line <= 9 ? [-5, 5, -5] : [5, -5, -5]); });
    // The CLS and SEP positions are read as content and ignored.
    const spans = await findSieveSpans(segs, tokenizer, async (ids) => infer(ids));
    expect(spans.map((s) => [s.startSec, s.endSec, s.kind])).toEqual([[60, 150, "ad"]]);
    const probs = segs.map((_, i) => (i === 3 || i === 5 ? 0.9 : 0.1));
    expect(probabilitiesToSpans(segs, probs, "ad")).toEqual([]);
  });
});

describe("BpeTokenizer", () => {
  const vocab: Record<string, number> = { a: 1, b: 2, ab: 3, "Ġ": 4, "Ġa": 5 };
  const tk = new BpeTokenizer({ added_tokens: [{ id: 99, content: "<x>", special: false }, { id: 98, content: "[CLS]", special: true }], model: { vocab, merges: ["a b", "Ġ a"] } });
  test("merges by rank, keeps the space with the word, and splits out added tokens", () => {
    expect(tk.encode("ab")).toEqual([3]);
    expect(tk.encode(" a")).toEqual([5]);
    expect(tk.encode("a<x>b")).toEqual([1, 99, 2]);
    expect(tk.encode("[CLS]")).toEqual([]); // special tokens are never read out of plain text
  });
});

describe("status rule", () => {
  test("a high SponsorSieve score alone is held", () => {
    const [c] = buildCandidates({ sieve: [sieve(300, 420, 0.97)], rules: [] });
    expect(c).toMatchObject({ status: "held", sieveScore: 0.97, ruleScore: null });
  });
  test("a high score with a rule span over it is auto", () => {
    const [c] = buildCandidates({ sieve: [sieve(300, 420, 0.95)], rules: [rule(310, 340)] });
    expect(c!.status).toBe("auto");
    expect(c!.reasons).toEqual(["promo code"]);
  });
  test("a high score with digital silence near both edges is auto; silence at one edge is not", () => {
    expect(buildCandidates({ sieve: [sieve(300, 420, 0.93)], rules: [], silences: [{ startSec: 299, endSec: 300.4 }, { startSec: 420, endSec: 421 }] })[0]!.status).toBe("auto");
    expect(buildCandidates({ sieve: [sieve(300, 420, 0.93)], rules: [], silences: [{ startSec: 299, endSec: 300.4 }, { startSec: 470, endSec: 471 }] })[0]!.status).toBe("held");
    expect(buildCandidates({ sieve: [sieve(300, 420, 0.93)], rules: [], silences: [{ startSec: 299, endSec: 300.4 }] })[0]!.status).toBe("held");
  });
  test("a score under 0.9 stays held even with a rule; a rule alone is held; self-promo is never auto", () => {
    expect(buildCandidates({ sieve: [sieve(300, 420, 0.85)], rules: [rule(310, 340)] })[0]!.status).toBe("held");
    expect(buildCandidates({ sieve: [], rules: [rule(100, 130)] })[0]).toMatchObject({ status: "held", sieveScore: null });
    expect(buildCandidates({ sieve: [sieve(300, 420, 0.99, "self_promo")], rules: [rule(310, 340)] })[0]).toMatchObject({ status: "held", kind: "selfpromo" });
  });
  test("sieve spans within 8 s join; a rule span near one only agrees with it and never moves its edges", () => {
    const out = buildCandidates({ sieve: [sieve(300, 400, 0.95)], rules: [rule(405, 440), rule(900, 930)] });
    expect(out.map((c) => [c.startSec, c.endSec, c.status])).toEqual([[300, 400, "auto"], [900, 930, "held"]]);
    expect(buildCandidates({ sieve: [sieve(300, 360, 0.95), sieve(365, 420, 0.92)], rules: [] }).map((c) => [c.startSec, c.endSec])).toEqual([[300, 420]]);
  });
});

describe("chat verification: confirm or trim, never widen", () => {
  const segs = lines(40); // 15 s lines, 0 to 600 s
  const c = cand({ startSec: 300, endSec: 420 }); // lines 20 to 27

  test("the prompt shows 60 s of context each side and marks only the candidate's own lines", () => {
    const { messages, inside, lines: shown } = verifyPrompt(c, segs);
    expect(shown[0]!.startSec).toBe(240); expect(shown[shown.length - 1]!.endSec).toBe(480);
    expect(inside.length).toBe(8);
    expect(messages[1]!.content.match(/\*/g)!.length).toBe(8);
  });
  test("a confirmation keeps the span and records that the model agreed", async () => {
    const [out] = await verifyCandidates([c], segs, async () => '{"ad":true,"startLine":5,"endLine":12}');
    expect(out).toMatchObject({ startSec: 300, endSec: 420, verdict: "confirmed", status: "auto" });
  });
  test("a trim shortens the span to the lines the model kept", async () => {
    const [out] = await verifyCandidates([c], segs, async () => '{"ad":true,"startLine":7,"endLine":11}');
    expect(out).toMatchObject({ startSec: 330, endSec: 405, verdict: "trimmed", status: "auto" });
  });
  test("a model that asks for lines outside the span cannot widen it", async () => {
    const [out] = await verifyCandidates([c], segs, async () => '{"ad":true,"startLine":1,"endLine":17}');
    expect(out!.startSec).toBe(300); expect(out!.endSec).toBe(420);
    const [shifted] = await verifyCandidates([c], segs, async () => 'Sure: {"ad":true,"startLine":0,"endLine":99}');
    expect(shifted!.startSec).toBe(300); expect(shifted!.endSec).toBe(420);
  });
  test("a trim to under 10 s is held, 'not an ad' holds, nothing is deleted", async () => {
    const [tiny] = await verifyCandidates([c], lines(120, 5), async () => '{"ad":true,"startLine":5,"endLine":6}'); // two 5 s lines
    expect(tiny).toMatchObject({ status: "held", verdict: "trimmed" });
    const [no] = await verifyCandidates([c], segs, async () => '{"ad":false}');
    expect(no).toMatchObject({ status: "held", verdict: "not-ad", startSec: 300, endSec: 420 });
  });
  test("a model that is down or answers badly leaves the candidate as it was", async () => {
    const [down] = await verifyCandidates([c], segs, async () => { throw new Error("connection refused"); });
    expect(down).toMatchObject({ status: "auto", verdict: "failed", startSec: 300, endSec: 420 });
    const [junk] = await verifyCandidates([c], segs, async () => "I think so!");
    expect(junk).toMatchObject({ status: "auto", verdict: "failed" });
    await expect(verifyCandidates([c], segs, async () => { throw new Error("Cancelled."); })).rejects.toThrow("Cancelled");
  });
  test("a model cannot create a span: only candidates are asked about", async () => {
    let calls = 0;
    const out = await sieveCandidates({ sieve: [], rules: [], segments: segs, durationSec: 600, llm: async () => { calls++; return '{"ad":true}'; } });
    expect(out).toEqual([]); expect(calls).toBe(0);
  });
});

describe("snapping", () => {
  test("edges move to a nearby digital silence and spans never cross", () => {
    const out = snapCandidates([cand({ startSec: 300, endSec: 420 }), cand({ startSec: 425, endSec: 500 })], [{ startSec: 298, endSec: 299 }, { startSec: 421.5, endSec: 422 }], 1000);
    expect(out[0]!.startSec).toBeLessThanOrEqual(300);
    expect(out[0]!.endSec).toBeLessThanOrEqual(out[1]!.startSec);
    expect(snapCandidates([cand()], [], 1000)[0]).toEqual(cand());
  });
});
