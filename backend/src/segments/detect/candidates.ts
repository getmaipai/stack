// Candidate step for audio with no clean copy to align against (stitched or baked-in ads).
// 1. SponsorSieve spans plus rule spans become candidates. A candidate is "auto" only when SponsorSieve is sure (score >= 0.9)
//    AND something independent agrees: a rule span overlaps it, or digital silence sits at both of its edges. Everything else is held.
// 2. The chat model reads each candidate with about 60 s of context on each side and may only confirm it or trim it. It can never
//    widen a span, and it never creates one. A "not an ad" answer holds the candidate; it never deletes it.
// 3. Edges snap to nearby digital silence.
// Pure: the model, the silences and the chat client are passed in, so tests script all three.
import { snapAll } from "../core/boundarySnap";
import type { SieveSpan } from "./sponsorSieve";
import { formatClock, type TranscriptSegment } from "./transcript";
import type { LlmClient } from "./llm";

export const AUTO_SIEVE_SCORE = 0.9;
export const SILENCE_PAIR_TOLERANCE_SEC = 10;
export const VERIFY_CONTEXT_SEC = 60;
export const SNAP_MAX_SHIFT_SEC = 10;
/** A trim that leaves less than this is not a sponsor read; the candidate is held instead of cut. */
export const TRIM_MIN_SEC = 10;
const JOIN_GAP_SEC = 8;

export interface RuleSpan { startSec: number; endSec: number; score: number; reasons?: string[] }
export interface Silence { startSec: number; endSec: number }

export type CandidateStatus = "auto" | "held";
export type Verdict = "unchecked" | "confirmed" | "trimmed" | "not-ad" | "failed";
export interface Candidate {
  startSec: number;
  endSec: number;
  kind: "ad" | "selfpromo";
  sieveScore: number | null;
  ruleScore: number | null;
  reasons: string[];
  silencePair: boolean;
  status: CandidateStatus;
  verdict: Verdict;
}

const overlaps = (a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }): boolean => Math.min(a.endSec, b.endSec) > Math.max(a.startSec, b.startSec);
const nearSilence = (t: number, silences: readonly Silence[]): boolean => silences.some((s) => Math.abs(s.startSec - t) <= SILENCE_PAIR_TOLERANCE_SEC || Math.abs(s.endSec - t) <= SILENCE_PAIR_TOLERANCE_SEC);

/** Sieve spans (merged within 8 s) with their rule evidence, plus the rule spans no sieve span is near. A rule span never moves a sieve span's edges: it only agrees with it. */
export function buildCandidates(input: { sieve: readonly SieveSpan[]; rules: readonly RuleSpan[]; silences?: readonly Silence[] }): Candidate[] {
  const silences = input.silences ?? [];
  const groups: Array<{ startSec: number; endSec: number; sieves: SieveSpan[] }> = [];
  for (const span of [...input.sieve].sort((a, b) => a.startSec - b.startSec)) {
    const last = groups[groups.length - 1];
    if (last && span.startSec - last.endSec <= JOIN_GAP_SEC) { last.endSec = Math.max(last.endSec, span.endSec); last.sieves.push(span); }
    else groups.push({ startSec: span.startSec, endSec: span.endSec, sieves: [span] });
  }
  const near = (a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }): boolean => a.startSec <= b.endSec + JOIN_GAP_SEC && b.startSec <= a.endSec + JOIN_GAP_SEC;
  const ruleOnly: Array<{ startSec: number; endSec: number; rules: RuleSpan[] }> = [];
  for (const r of [...input.rules].sort((a, b) => a.startSec - b.startSec)) {
    if (groups.some((g) => near(g, r))) continue;
    const last = ruleOnly[ruleOnly.length - 1];
    if (last && r.startSec - last.endSec <= JOIN_GAP_SEC) { last.endSec = Math.max(last.endSec, r.endSec); last.rules.push(r); }
    else ruleOnly.push({ startSec: r.startSec, endSec: r.endSec, rules: [r] });
  }
  const out: Candidate[] = groups.map((g) => {
    const ads = g.sieves.filter((s) => s.kind === "ad");
    const adScore = ads.length ? Math.max(...ads.map((s) => s.score)) : null;
    const rules = input.rules.filter((r) => near(g, r));
    const silencePair = nearSilence(g.startSec, silences) && nearSilence(g.endSec, silences);
    const auto = adScore !== null && adScore >= AUTO_SIEVE_SCORE && (rules.length > 0 || silencePair);
    return { startSec: g.startSec, endSec: g.endSec, kind: ads.length ? "ad" : "selfpromo", sieveScore: Math.max(...g.sieves.map((s) => s.score)), ruleScore: rules.length ? Math.max(...rules.map((r) => r.score)) : null, reasons: rules.flatMap((r) => r.reasons ?? []), silencePair, status: auto ? "auto" : "held", verdict: "unchecked" } satisfies Candidate;
  });
  for (const g of ruleOnly) out.push({ startSec: g.startSec, endSec: g.endSec, kind: "ad", sieveScore: null, ruleScore: Math.max(...g.rules.map((r) => r.score)), reasons: g.rules.flatMap((r) => r.reasons ?? []), silencePair: nearSilence(g.startSec, silences) && nearSilence(g.endSec, silences), status: "held", verdict: "unchecked" });
  return out.sort((a, b) => a.startSec - b.startSec);
}

function parseObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  for (const value of [text, fenced ?? "", text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try { const parsed: unknown = JSON.parse(value); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>; } catch { /* next */ }
  }
  return null;
}

/** Transcript lines around a candidate, numbered; the lines that start inside the candidate are the only ones the model may keep. */
export function verifyPrompt(c: Candidate, segments: readonly TranscriptSegment[]): { messages: Array<{ role: "system" | "user"; content: string }>; inside: number[]; lines: TranscriptSegment[] } {
  const lines = segments.filter((s) => s.endSec > c.startSec - VERIFY_CONTEXT_SEC && s.startSec < c.endSec + VERIFY_CONTEXT_SEC);
  const inside: number[] = [];
  lines.forEach((s, i) => { if (s.startSec >= c.startSec - 0.001 && s.startSec < c.endSec) inside.push(i + 1); });
  const text = lines.map((s, i) => `[${i + 1}]${inside.includes(i + 1) ? "*" : " "} ${formatClock(s.startSec)} ${s.text.replace(/\s+/g, " ").trim()}`).join("\n");
  const first = inside[0] ?? 1, last = inside[inside.length - 1] ?? lines.length;
  return {
    inside, lines,
    messages: [
      { role: "system", content: "You check one suspected advertisement in a podcast transcript. Lines marked with * are the suspected ad; the other lines are context. Decide whether the marked lines are an advertisement or sponsor read, and where it really starts and ends. Several sponsor reads in a row, and promos for other shows or networks, are all advertising: keep every one of them. Cut lines off an end only where they are clearly ordinary conversation of the show itself. You may keep all marked lines or cut lines off either end; you may not add lines outside the marked ones. Reply with strict JSON only: {\"ad\":true,\"startLine\":N,\"endLine\":M} using line numbers, or {\"ad\":false} when the marked lines are ordinary show content." },
      { role: "user", content: `Suspected ad: lines ${first} to ${last}.\n${text}` },
    ],
  };
}

/** Apply the model's answer: confirm, trim, or hold. The result is always inside the original span. */
export function applyVerdict(c: Candidate, reply: string, lines: readonly TranscriptSegment[], inside: readonly number[]): Candidate {
  const parsed = parseObject(reply);
  if (!parsed || !inside.length) return { ...c, verdict: "failed" };
  if (parsed.ad === false) return { ...c, status: "held", verdict: "not-ad" };
  const lo = inside[0]!, hi = inside[inside.length - 1]!;
  const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback);
  const startLine = Math.min(hi, Math.max(lo, num(parsed.startLine, lo)));
  const endLine = Math.max(startLine, Math.min(hi, num(parsed.endLine, hi)));
  const startSec = Math.max(c.startSec, lines[startLine - 1]!.startSec);
  const endSec = Math.min(c.endSec, lines[endLine - 1]!.endSec);
  if (startLine === lo && endLine === hi) return { ...c, verdict: "confirmed" };
  if (endSec - startSec < TRIM_MIN_SEC) return { ...c, status: "held", verdict: "trimmed", startSec, endSec: Math.max(endSec, startSec + 0.001) };
  return { ...c, startSec, endSec, verdict: "trimmed" };
}

/** Ask the chat model about each candidate in turn. A failed call keeps the candidate as it was. */
export async function verifyCandidates(candidates: readonly Candidate[], segments: readonly TranscriptSegment[], llm: LlmClient): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const c of candidates) {
    const { messages, inside, lines } = verifyPrompt(c, segments);
    let reply = "";
    try { reply = await llm(messages); } catch (error) {
      if ((error as { name?: string })?.name === "AbortError" || /cancel/i.test(String((error as Error)?.message))) throw error;
      out.push({ ...c, verdict: "failed" }); continue;
    }
    out.push(applyVerdict(c, reply, lines, inside));
  }
  return out;
}

/** Move each edge to a digital silence within SNAP_MAX_SHIFT_SEC. Spans keep their order and never cross. */
export function snapCandidates(candidates: readonly Candidate[], silences: readonly Silence[], durationSec: number): Candidate[] {
  if (!silences.length || !candidates.length) return [...candidates];
  const order = candidates.map((c, i) => ({ c, i })).sort((a, b) => a.c.startSec - b.c.startSec);
  const snapped = snapAll(order.map((o) => ({ startSec: o.c.startSec, endSec: o.c.endSec })), silences, SNAP_MAX_SHIFT_SEC, durationSec);
  const result = new Array<Candidate>(candidates.length);
  order.forEach((o, k) => { result[o.i] = { ...o.c, startSec: snapped[k]!.startSec, endSec: snapped[k]!.endSec }; });
  return result;
}

/** The whole step. `llm` is optional: without it candidates keep their rule-based status and edges still snap. */
export async function sieveCandidates(input: { sieve: readonly SieveSpan[]; rules: readonly RuleSpan[]; segments: readonly TranscriptSegment[]; silences?: readonly Silence[]; durationSec: number; llm?: LlmClient }): Promise<Candidate[]> {
  let candidates = buildCandidates({ sieve: input.sieve, rules: input.rules, silences: input.silences });
  if (input.llm) candidates = await verifyCandidates(candidates, input.segments, input.llm);
  return snapCandidates(candidates, input.silences ?? [], input.durationSec);
}
