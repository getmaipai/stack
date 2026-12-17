// PERCEPT-02 speech bench: Parakeet v3 (mlx) against Whisper large v3 turbo on Latin American
// Spanish, Brazilian Portuguese and English. Scores word error rate per language and Whisper
// language detection accuracy over the 90 FLEURS clips, then writes docs/reports/
// stt-languages-bench.json and docs/reports/stt-languages-bench.md.
// Usage: bun run scripts/bench/stt-languages.ts [--verify]

import { homedir } from "node:os";
import { join, resolve } from "node:path";

const BENCH_DIR = join(homedir(), "scratch/maipai-weights/percept-stt");
const AUDIO_DIR = join(BENCH_DIR, "audio");
const PY = join(BENCH_DIR, "venv/bin/python");
const TRANSCRIBE_PY = resolve(import.meta.dir, "stt-languages/transcribe.py");
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const REPORT_JSON = join(REPO_ROOT, "docs/reports/stt-languages-bench.json");
const REPORT_MD = join(REPO_ROOT, "docs/reports/stt-languages-bench.md");

type EngineId = "parakeet" | "whisper";
type Language = "es" | "pt" | "en";
const LANGUAGE_LABEL: Record<Language, string> = { es: "Spanish (LatAm)", pt: "Portuguese (BR)", en: "English" };
const ENGINES: { id: EngineId; label: string; model: string }[] = [
  { id: "parakeet", label: "Parakeet v3", model: "mlx-community/parakeet-tdt-0.6b-v3" },
  { id: "whisper", label: "Whisper large v3 turbo", model: "mlx-community/whisper-large-v3-turbo" },
];

type TruthEntry = { language: Language; text: string };
type ClipResult = { text: string; language: string | null; seconds: number };
type ClipScore = {
  file: string;
  language: Language;
  wer: number;
  edits: number;
  truthWords: number;
  detectedLanguage: string | null;
  languageCorrect: boolean | null;
  audioSeconds: number;
};
type EngineReport = {
  engine: EngineId;
  model: string;
  wallSeconds: number;
  transcribedSeconds: number;
  realTimeFactor: number;
  secondsPerClip: number;
  clips: ClipScore[];
  byLanguage: Record<string, { clips: number; wer: number; edits: number; truthWords: number; languageDetectionAccuracy: number | null }>;
};
type Report = {
  generatedAt: string;
  dataset: string;
  engines: Record<EngineId, EngineReport>;
};

// Lowercase, strip punctuation, keep accents.
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function words(text: string): string[] {
  const normalized = normalize(text);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

function editDistance(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return prev[b.length]!;
}

async function runEngine(engine: EngineId): Promise<{ results: Record<string, ClipResult>; wallSeconds: number }> {
  const started = performance.now();
  const proc = Bun.spawn([PY, TRANSCRIBE_PY, engine, AUDIO_DIR], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  const wallSeconds = (performance.now() - started) / 1000;
  if (exitCode !== 0) throw new Error(`${engine} exited with ${exitCode}\n${stderr}`);
  try {
    return { results: JSON.parse(stdout) as Record<string, ClipResult>, wallSeconds };
  } catch (error) {
    throw new Error(`${engine} did not print valid JSON: ${String(error)}\n--- stderr ---\n${stderr}`);
  }
}

function scoreEngine(id: EngineId, model: string, results: Record<string, ClipResult>, truth: Record<string, TruthEntry>, wallSeconds: number): EngineReport {
  const files = Object.keys(truth).sort();
  const clips: ClipScore[] = [];
  for (const file of files) {
    const entry = truth[file]!;
    const result = results[file];
    if (!result) throw new Error(`${id} returned no result for ${file}`);
    const truthWordsList = words(entry.text);
    const hypothesisWordsList = words(result.text);
    const edits = editDistance(truthWordsList, hypothesisWordsList);
    const detected = result.language ?? null;
    clips.push({
      file,
      language: entry.language,
      wer: truthWordsList.length > 0 ? edits / truthWordsList.length : 0,
      edits,
      truthWords: truthWordsList.length,
      detectedLanguage: detected,
      languageCorrect: detected === null ? null : detected === entry.language,
      audioSeconds: result.seconds,
    });
  }
  const byLanguage: EngineReport["byLanguage"] = {};
  for (const language of [...new Set(clips.map((c) => c.language))].sort()) {
    const group = clips.filter((c) => c.language === language);
    const edits = group.reduce((sum, c) => sum + c.edits, 0);
    const truthWords = group.reduce((sum, c) => sum + c.truthWords, 0);
    const detectable = group.filter((c) => c.languageCorrect !== null);
    byLanguage[language] = {
      clips: group.length,
      wer: truthWords > 0 ? edits / truthWords : 0,
      edits,
      truthWords,
      languageDetectionAccuracy: detectable.length > 0
        ? detectable.filter((c) => c.languageCorrect).length / detectable.length
        : null,
    };
  }
  const transcribedSeconds = clips.reduce((sum, c) => sum + c.audioSeconds, 0);
  return {
    engine: id,
    model,
    wallSeconds: Number(wallSeconds.toFixed(2)),
    transcribedSeconds: Number(transcribedSeconds.toFixed(2)),
    realTimeFactor: transcribedSeconds > 0 ? Number((wallSeconds / transcribedSeconds).toFixed(3)) : 0,
    secondsPerClip: Number((wallSeconds / clips.length).toFixed(3)),
    clips,
    byLanguage,
  };
}

function fmtPct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function buildMarkdown(report: Report): string {
  const lines: string[] = [];
  lines.push("# Speech bench: Parakeet v3 vs Whisper large v3 turbo");
  lines.push("");
  lines.push(`Generated ${report.generatedAt.slice(0, 10)}. 90 FLEURS test clips, 30 per language: Latin American Spanish, Brazilian Portuguese, English.`);
  lines.push("");
  lines.push("| Engine | Language | Clips | WER | Lang detect | Sec/clip |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const engine of Object.values(report.engines)) {
    for (const [language, totals] of Object.entries(engine.byLanguage)) {
      lines.push(`| ${engine.model.split("/").pop()} | ${LANGUAGE_LABEL[language as Language] ?? language} | ${totals.clips} | ${(totals.wer * 100).toFixed(2)}% | ${fmtPct(totals.languageDetectionAccuracy)} | ${engine.secondsPerClip.toFixed(2)} |`);
    }
  }
  lines.push("");
  lines.push("Note: FLEURS is read speech recorded in the studio style of the source readings, not room speech with far-field mics, noise or overlapping talk.");
  lines.push("");
  const parakeet = report.engines.parakeet!;
  const whisper = report.engines.whisper!;
  const pooledWer = (engine: EngineReport): number => {
    const edits = Object.values(engine.byLanguage).reduce((sum, t) => sum + t.edits, 0);
    const truthWords = Object.values(engine.byLanguage).reduce((sum, t) => sum + t.truthWords, 0);
    return truthWords > 0 ? edits / truthWords : 0;
  };
  const p = pooledWer(parakeet);
  const w = pooledWer(whisper);
  const winner = p <= w ? parakeet : whisper;
  const loser = winner === parakeet ? whisper : parakeet;
  const speedNote = winner.secondsPerClip <= loser.secondsPerClip
    ? `and it is faster (${winner.secondsPerClip.toFixed(2)} s/clip vs ${loser.secondsPerClip.toFixed(2)})`
    : `though slower (${winner.secondsPerClip.toFixed(2)} s/clip vs ${loser.secondsPerClip.toFixed(2)})`;
  lines.push(`Verdict: keep ${winner.model}. Pooled WER ${(p * 100).toFixed(2)}% vs ${(w * 100).toFixed(2)}% ${speedNote}.`);
  if (Math.abs(p - w) < 0.02) {
    lines.push(`The two pooled word error rates differ by under two points (${(p * 100).toFixed(2)}% vs ${(w * 100).toFixed(2)}%), so on 30 clips per language they cannot be told apart. Pick on speed and on whether you need language detection, then repeat on more clips.`);
  }
  lines.push("");
  lines.push("By language (under two points apart counts as a tie):");
  for (const [language, totals] of Object.entries(parakeet.byLanguage)) {
    const other = whisper.byLanguage[language];
    if (!other) continue;
    const label = LANGUAGE_LABEL[language as Language] ?? language;
    const numbers = `Parakeet ${(totals.wer * 100).toFixed(2)}%, Whisper ${(other.wer * 100).toFixed(2)}%`;
    if (Math.abs(totals.wer - other.wer) < 0.02) lines.push(`- ${label}: tie (${numbers}).`);
    else lines.push(`- ${label}: ${totals.wer < other.wer ? "Parakeet" : "Whisper"} is better (${numbers}).`);
  }
  const detection = Object.entries(whisper.byLanguage)
    .map(([language, totals]) => `${language} ${fmtPct(totals.languageDetectionAccuracy)}`)
    .join(", ");
  lines.push(`Whisper language detection: ${detection}. Parakeet reports no language, so anything needing it has to come from Whisper.`);
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  if (process.argv.includes("--verify")) {
    const missing: string[] = [];
    let json: Report | null = null;
    try {
      json = (await Bun.file(REPORT_JSON).json()) as Report;
    } catch {
      missing.push("docs/reports/stt-languages-bench.json is missing or unreadable");
    }
    let md = "";
    try {
      md = await Bun.file(REPORT_MD).text();
    } catch {
      missing.push("docs/reports/stt-languages-bench.md is missing");
    }
    if (json) {
      for (const { id } of ENGINES) {
        const clips = json.engines?.[id]?.clips;
        if (!Array.isArray(clips)) {
          missing.push(`JSON has no engines.${id}.clips array`);
          continue;
        }
        if (clips.length !== 90) missing.push(`JSON engines.${id}.clips holds ${clips.length} clips, expected 90`);
        const unscored = clips.filter((c: any) => typeof c?.wer !== "number").length;
        if (unscored > 0) missing.push(`JSON engines.${id} has ${unscored} clips without a numeric wer`);
        for (const language of ["es", "pt", "en"]) {
          const count = clips.filter((c: any) => c?.language === language && typeof c?.wer === "number").length;
          if (count !== 30) missing.push(`JSON engines.${id} scores ${count} ${language} clips, expected 30`);
        }
      }
    }
    if (md && !md.split("\n").some((line) => line.startsWith("Verdict:"))) {
      missing.push("markdown has no line starting with Verdict:");
    }
    if (missing.length > 0) {
      console.error(`Verify failed:\n- ${missing.join("\n- ")}\nRun: cd backend && bun run bench:stt-languages`);
      process.exit(1);
    }
    console.log("Verify passed: 30 scored clips per language for both engines, markdown carries a Verdict line.");
    return;
  }

  const truth = await Bun.file(join(BENCH_DIR, "truth.json")).json() as Record<string, TruthEntry>;
  const files = Object.keys(truth).sort();
  if (files.length !== 90) throw new Error(`truth.json holds ${files.length} clips, expected 90`);

  const engines = {} as Record<EngineId, EngineReport>;
  for (const { id, model } of ENGINES) {
    const run = await runEngine(id);
    engines[id] = scoreEngine(id, model, run.results, truth, run.wallSeconds);
    console.log(`${id}: ${Object.entries(engines[id].byLanguage).map(([lang, t]) => `${lang} WER ${(t.wer * 100).toFixed(2)}%`).join(", ")}`);
  }

  const report: Report = { generatedAt: new Date().toISOString(), dataset: "FLEURS test, CC BY 4.0, 16 kHz mono", engines };
  await Bun.write(REPORT_JSON, `${JSON.stringify(report, null, 2)}\n`);
  await Bun.write(REPORT_MD, buildMarkdown(report));
  console.log(`Wrote ${REPORT_JSON} and ${REPORT_MD}`);
}

await main();