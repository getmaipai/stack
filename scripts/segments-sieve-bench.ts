// Measures the SponsorSieve candidate step on a stitched copy (ads baked in) and its clean copy.
// usage: bun scripts/segments-sieve-bench.ts DIR PART_DIR CHAT_PORT STITCHED_AUDIO CLEAN_AUDIO
//   DIR holds chrome.transcript.json (stitched), curl.transcript.json (clean) and truth.json (ranges inserted into the stitched copy).
// Optional env: TRUTH=FILE replaces DIR/truth.json; SIEVE_CACHE=PREFIX caches the model's spans.
//   PART_DIR holds model_int8.onnx and tokenizer.json. CHAT_PORT is a llama-server (OpenAI chat) to verify with, or 0 for none.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createSponsorSieve } from "../backend/src/segments/detect/sponsorSieveEngine";
import { findHeuristicCandidates } from "../backend/src/segments/detect/heuristics";
import { sieveCandidates, type Candidate } from "../backend/src/segments/detect/candidates";
import { findDigitalSilences } from "../backend/src/segments/bumper";

const [dir, partDir, port, stitchedAudio, cleanAudio] = Bun.argv.slice(2);
if (!dir || !partDir || port === undefined || !stitchedAudio || !cleanAudio) throw new Error("usage: segments-sieve-bench.ts DIR PART_DIR CHAT_PORT STITCHED_AUDIO CLEAN_AUDIO");
const truth = JSON.parse(readFileSync(process.env.TRUTH ?? join(dir, "truth.json"), "utf8")) as Array<{ startSec: number; endSec: number }>;
const load = (name: string) => (JSON.parse(readFileSync(join(dir, name), "utf8")) as Array<{ start: number; end: number; text: string }>).map((s) => ({ startSec: s.start, endSec: s.end, text: s.text }));
const sieve = createSponsorSieve({ model: join(partDir, "model_int8.onnx"), tokenizer: join(partDir, "tokenizer.json") });
const llm = Number(port) > 0 ? async (messages: Array<{ role: string; content: string }>) => {
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "chat", messages, temperature: 0, max_tokens: 1200 }) });
  const j = await r.json() as { choices?: Array<{ message?: { content?: string } }> };
  return j.choices?.[0]?.message?.content ?? "";
} : undefined;

function pcm(path: string): Int16Array {
  const out = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"], { maxBuffer: 1 << 30 });
  if (out.status !== 0) throw new Error(`ffmpeg failed on ${path}`);
  const b = out.stdout; return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength - (b.byteLength % 2)));
}
const overlap = (a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }) => Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
function score(spans: Array<{ startSec: number; endSec: number }>): { recall: number; precision: number; falseSec: number; missedSec: number; adHit: string } {
  const truthSec = truth.reduce((n, t) => n + (t.endSec - t.startSec), 0);
  const predSec = spans.reduce((n, s) => n + (s.endSec - s.startSec), 0);
  const inter = spans.reduce((n, s) => n + truth.reduce((m, t) => m + overlap(s, t), 0), 0);
  return { recall: +(inter / truthSec).toFixed(3), precision: predSec ? +(inter / predSec).toFixed(3) : 1, falseSec: Math.round(predSec - inter), missedSec: Math.round(truthSec - inter), adHit: truth.map((t) => Math.round(100 * spans.reduce((m, s) => m + overlap(s, t), 0) / (t.endSec - t.startSec)) + "%").join(" ") };
}
const row = (c: Candidate) => `${Math.round(c.startSec)}-${Math.round(c.endSec)} ${c.status} s=${c.sieveScore?.toFixed(2) ?? "-"} r=${c.ruleScore ?? "-"} sil=${c.silencePair ? 1 : 0} ${c.verdict}`;

for (const [name, audio, segs] of [["stitched", stitchedAudio, load("chrome.transcript.json")], ["clean", cleanAudio, load("curl.transcript.json")]] as const) {
  const duration = segs[segs.length - 1]!.endSec;
  const silences = findDigitalSilences(pcm(audio), 16000);
  const rules = findHeuristicCandidates(segs).map((c) => ({ startSec: c.startSec, endSec: c.endSec, score: c.score, reasons: c.reasons }));
  const t0 = performance.now();
  // SIEVE_CACHE=FILE_PREFIX reuses the model's spans between runs (the model is the slow part); the first run writes them.
  const cache = process.env.SIEVE_CACHE ? `${process.env.SIEVE_CACHE}.${name}.json` : null;
  const cached = cache && existsSync(cache) ? JSON.parse(readFileSync(cache, "utf8")) as { spans: Awaited<ReturnType<typeof sieve.spans>>; sec: number } : null;
  const spans = cached?.spans ?? await sieve.spans(segs);
  const sieveSec = cached?.sec ?? (performance.now() - t0) / 1000;
  if (cache && !cached) writeFileSync(cache, JSON.stringify({ spans, sec: sieveSec }));
  const t1 = performance.now();
  const noModel = await sieveCandidates({ sieve: spans, rules, segments: segs, silences, durationSec: duration });
  const t2 = performance.now();
  const withModel = await sieveCandidates({ sieve: spans, rules, segments: segs, silences, durationSec: duration, llm });
  const verifySec = (performance.now() - t2) / 1000;
  const result: Record<string, unknown> = { name, durationSec: Math.round(duration), silences: silences.length, sieveSec: +sieveSec.toFixed(1), verifySec: +verifySec.toFixed(1), perHourSec: +(((sieveSec + verifySec) / duration) * 3600).toFixed(1) };
  const all = (cs: Candidate[]) => cs.filter((c) => c.kind === "ad");
  const auto = (cs: Candidate[]) => all(cs).filter((c) => c.status === "auto");
  if (name === "stitched") Object.assign(result, {
    rules: score(rules), sieve: score(spans.filter((s) => s.kind === "ad")),
    candidatesAll: score(all(noModel)), candidatesAuto: score(auto(noModel)),
    verifiedAll: score(all(withModel)), verifiedAuto: score(auto(withModel)),
  });
  else Object.assign(result, { rulesSpans: rules.length, sieveSpans: spans.length, candidates: all(noModel).length, auto: auto(noModel).length, verifiedAll: all(withModel).length, verifiedAuto: auto(withModel).length, falseSecAll: Math.round(all(withModel).reduce((n, c) => n + c.endSec - c.startSec, 0)) });
  console.log(JSON.stringify(result));
  console.log("  no-model:", noModel.map(row).join(" | "));
  console.log("  verified:", withModel.map(row).join(" | "));
  void t1;
}
