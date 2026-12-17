// PERCEPT-05 text reader bench: runs vision_read (Apple Vision) and RapidOCR over the 30
// generated pictures, scores character error rate and accent recall against truth.json, and
// writes docs/reports/read-text-bench.json plus docs/reports/read-text-bench.md.
// Usage: bun run scripts/bench/read-text.ts [--verify]

import { homedir } from "node:os";
import { join, resolve } from "node:path";

const BENCH_DIR = join(homedir(), "scratch/maipai-weights/percept-read-text");
const IMAGES_DIR = join(BENCH_DIR, "images");
const MODELS_DIR = join(BENCH_DIR, "models");
const VISION_READ = join(BENCH_DIR, "vision_read");
const RAPID_PY = join(BENCH_DIR, "venv/bin/python");
const RAPID_SCRIPT = resolve(import.meta.dir, "read-text/rapid_read.py");
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const REPORT_JSON = join(REPO_ROOT, "docs/reports/read-text-bench.json");
const REPORT_MD = join(REPO_ROOT, "docs/reports/read-text-bench.md");

type Language = "en" | "es" | "pt_br";
const LOCALE: Record<Language, string> = { en: "en-US", es: "es-ES", pt_br: "pt-BR" };
const ACCENTED = new Set("ñáéíóúâêôãõçü".split(""));

type TruthEntry = { language: Language; kind: string; lines: string[] };
type PictureScore = {
  file: string;
  language: Language;
  kind: string;
  cer: number;
  edits: number;
  truthChars: number;
  accentTotal: number;
  accentFound: number;
  accentRecall: number | null;
  truthLines: string[];
  matchedLines: string[];
};
type LanguageTotals = { pictures: number; cer: number; accentRecall: number | null };
type ReaderReport = {
  reader: string;
  wallSeconds: number;
  secondsPerPicture: number;
  pictures: PictureScore[];
  byLanguage: Record<string, LanguageTotals>;
};

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr: number[] = [i];
    for (let j = 1; j <= n; j++) {
      curr[j] = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = curr;
  }
  return prev[n]!;
}

function closestLine(truth: string, candidates: string[]): string {
  let best = "";
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const dist = editDistance(truth, candidate);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

function scorePictures(reader: string, files: string[], truth: Record<string, TruthEntry>, linesByFile: Map<string, string[]>): ReaderReport {
  const pictures: PictureScore[] = [];
  for (const file of files) {
    const entry = truth[file];
    if (!entry) throw new Error(`truth.json has no entry for ${file}`);
    const candidates = linesByFile.get(file) ?? [];
    const matchedLines = entry.lines.map((line) => closestLine(line, candidates));
    let edits = 0;
    let truthChars = 0;
    let accentTotal = 0;
    let accentFound = 0;
    entry.lines.forEach((line, index) => {
      const matched = matchedLines[index] ?? "";
      edits += editDistance(line, matched);
      truthChars += line.length;
      for (const char of line) {
        if (!ACCENTED.has(char)) continue;
        accentTotal += 1;
        if (matched.includes(char)) accentFound += 1;
      }
    });
    pictures.push({
      file,
      language: entry.language,
      kind: entry.kind,
      cer: truthChars > 0 ? edits / truthChars : 0,
      edits,
      truthChars,
      accentTotal,
      accentFound,
      accentRecall: accentTotal > 0 ? accentFound / accentTotal : null,
      truthLines: entry.lines,
      matchedLines,
    });
  }
  const languages = [...new Set(pictures.map((p) => p.language))].sort();
  const byLanguage: Record<string, LanguageTotals> = {};
  for (const language of languages) {
    const group = pictures.filter((p) => p.language === language);
    const edits = group.reduce((sum, p) => sum + p.edits, 0);
    const chars = group.reduce((sum, p) => sum + p.truthChars, 0);
    const accentTotal = group.reduce((sum, p) => sum + p.accentTotal, 0);
    const accentFound = group.reduce((sum, p) => sum + p.accentFound, 0);
    byLanguage[language] = {
      pictures: group.length,
      cer: chars > 0 ? edits / chars : 0,
      accentRecall: accentTotal > 0 ? accentFound / accentTotal : null,
    };
  }
  return { reader, wallSeconds: 0, secondsPerPicture: 0, pictures, byLanguage };
}

async function runReader(command: string[], cwd: string): Promise<{ stdout: string; stderr: string; wallSeconds: number }> {
  const started = performance.now();
  const proc = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  const wallSeconds = (performance.now() - started) / 1000;
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} exited with ${exitCode}\n${stderr}`);
  }
  return { stdout, stderr, wallSeconds };
}

function parseVisionRead(stdout: string): string[] {
  return stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

function parseRapidRead(stdout: string): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const raw of stdout.split("\n")) {
    const marker = /^---IMAGE---(.+)$/.exec(raw.trim());
    if (marker) {
      const file = marker[1]!.trim();
      current = [];
      byFile.set(file, current);
      continue;
    }
    if (!current) continue; // log lines before the first picture marker
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.includes("INFO") || line.startsWith("[")) continue;
    current.push(line);
  }
  return byFile;
}

function fmtPct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function buildMarkdown(vision: ReaderReport, rapid: ReaderReport): string {
  const lines: string[] = [];
  lines.push("# Read-text bench: vision_read vs RapidOCR");
  lines.push("");
  lines.push("Generated stand-in pictures (rendered screens and labels), not photos.");
  lines.push("");
  lines.push("| Reader | Language | Pictures | CER | Accent recall |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const report of [vision, rapid]) {
    for (const language of Object.keys(report.byLanguage).sort()) {
      const totals = report.byLanguage[language]!;
      lines.push(`| ${report.reader} | ${language} | ${totals.pictures} | ${(totals.cer * 100).toFixed(2)}% | ${fmtPct(totals.accentRecall)} |`);
    }
  }
  lines.push("");
  lines.push(`Speed: ${vision.reader} ${vision.secondsPerPicture.toFixed(3)} s/picture, ${rapid.reader} ${rapid.secondsPerPicture.toFixed(3)} s/picture.`);
  lines.push("");
  const pooled = (report: ReaderReport) => {
    const edits = report.pictures.reduce((sum, p) => sum + p.edits, 0);
    const chars = report.pictures.reduce((sum, p) => sum + p.truthChars, 0);
    const accentTotal = report.pictures.reduce((sum, p) => sum + p.accentTotal, 0);
    const accentFound = report.pictures.reduce((sum, p) => sum + p.accentFound, 0);
    return { cer: edits / chars, accentRecall: accentTotal > 0 ? accentFound / accentTotal : null };
  };
  const v = pooled(vision);
  const r = pooled(rapid);
  const winner = v.cer <= r.cer ? vision : rapid;
  const loser = winner === vision ? rapid : vision;
  const w = winner === vision ? v : r;
  const l = winner === vision ? r : v;
  const speedNote = winner.secondsPerPicture <= loser.secondsPerPicture
    ? `and it is faster (${winner.secondsPerPicture.toFixed(3)} s/picture vs ${loser.secondsPerPicture.toFixed(3)})`
    : `though slower (${winner.secondsPerPicture.toFixed(3)} s/picture vs ${loser.secondsPerPicture.toFixed(3)})`;
  lines.push(`Verdict: keep ${winner.reader}. It scored lower CER (${(w.cer * 100).toFixed(2)}% vs ${(l.cer * 100).toFixed(2)}%) ${speedNote}.`);
  if (Math.abs(v.cer - r.cer) < 0.01) lines.push("The two are within one point of character error, which these 30 generated pictures cannot separate. RapidOCR is already shipped by Home and runs on every hub, so it is the safer one to keep; repeat on real photos before relying on this.");
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const verifyOnly = process.argv.includes("--verify");
  if (verifyOnly) {
    const missing: string[] = [];
    let json: any = null;
    try {
      json = await Bun.file(REPORT_JSON).json();
    } catch {
      missing.push("docs/reports/read-text-bench.json is missing or unreadable");
    }
    let md = "";
    try {
      md = await Bun.file(REPORT_MD).text();
    } catch {
      missing.push("docs/reports/read-text-bench.md is missing");
    }
    if (json) {
      for (const reader of ["vision_read", "rapidocr"]) {
        const pictures = json.readers?.[reader]?.pictures;
        if (!Array.isArray(pictures)) {
          missing.push(`JSON has no readers.${reader}.pictures array`);
        } else if (pictures.length !== 30) {
          missing.push(`JSON readers.${reader}.pictures holds ${pictures.length} pictures, expected 30`);
        } else {
          const unscored = pictures.filter((p: any) => typeof p?.cer !== "number").length;
          if (unscored > 0) missing.push(`JSON readers.${reader} has ${unscored} pictures without a numeric cer`);
        }
      }
    }
    if (md && !md.split("\n").some((line) => line.startsWith("Verdict:"))) {
      missing.push("markdown has no line starting with Verdict:");
    }
    if (missing.length > 0) {
      console.error(`Verify failed:\n- ${missing.join("\n- ")}\nRun: cd backend && bun run bench:read-text`);
      process.exit(1);
    }
    console.log("Verify passed: 30 scored pictures for both readers, markdown carries a Verdict line.");
    return;
  }

  const truthFile = Bun.file(join(IMAGES_DIR, "truth.json"));
  const truth = await truthFile.json() as Record<string, TruthEntry>;
  const files = Object.keys(truth).sort();
  if (files.length !== 30) {
    throw new Error(`truth.json holds ${files.length} pictures, expected 30`);
  }

  // Warm up vision_read once so the timed pass reflects steady-state cost.
  await runReader([VISION_READ, join(IMAGES_DIR, files[0]!), LOCALE[truth[files[0]!]!.language]], REPO_ROOT);

  const visionStarted = performance.now();
  const visionLines = new Map<string, string[]>();
  for (const file of files) {
    const { stdout } = await runReader([VISION_READ, join(IMAGES_DIR, file), LOCALE[truth[file]!.language] ?? "en-US"], REPO_ROOT);
    visionLines.set(file, parseVisionRead(stdout));
  }
  const visionWall = (performance.now() - visionStarted) / 1000;

  const rapidRun = await runReader([RAPID_PY, RAPID_SCRIPT, IMAGES_DIR, MODELS_DIR], REPO_ROOT);
  const rapidLines = parseRapidRead(rapidRun.stdout);

  const vision = scorePictures("vision_read", files, truth, visionLines);
  vision.wallSeconds = visionWall;
  vision.secondsPerPicture = visionWall / files.length;
  const rapid = scorePictures("rapidocr", files, truth, rapidLines);
  rapid.wallSeconds = rapidRun.wallSeconds;
  rapid.secondsPerPicture = rapidRun.wallSeconds / files.length;

  const report = {
    generatedAt: new Date().toISOString(),
    images: files.length,
    readers: { vision_read: vision, rapidocr: rapid },
  };
  await Bun.write(REPORT_JSON, `${JSON.stringify(report, null, 2)}\n`);
  await Bun.write(REPORT_MD, buildMarkdown(vision, rapid));
  console.log(`Wrote ${REPORT_JSON} and ${REPORT_MD}`);
  console.log(`vision_read: CER ${(Object.values(vision.byLanguage).reduce((s, t) => s + t.cer, 0) / Object.keys(vision.byLanguage).length * 100).toFixed(2)}% avg, ${vision.secondsPerPicture.toFixed(3)} s/picture`);
  console.log(`rapidocr: CER ${(Object.values(rapid.byLanguage).reduce((s, t) => s + t.cer, 0) / Object.keys(rapid.byLanguage).length * 100).toFixed(2)}% avg, ${rapid.secondsPerPicture.toFixed(3)} s/picture`);
}

await main();