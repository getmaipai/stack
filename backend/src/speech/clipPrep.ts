// Clip preparation for a made voice: from the recordings a person uploads to a speech-only dataset, an exact-words reference
// and the number of clean speech seconds. Generic: nothing here knows a voice, a person or a character. The steps are voice
// isolation (optional), splitting at silences, the words of each piece from the speech-to-text role, and building the reference.
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { mediaDeps } from "@/media/jobs";
import { settingValues } from "@/settings";
import { voiceTrainingEnvironment } from "@/speech/voiceConversion";

export const VOICE_DATASETS_DIR = () => join(dataDir, "voice-datasets");
export const DATASET_ID = /^ds-[0-9a-f]{16}$/;
export const TRAINING_SAMPLE_RATE = 40_000;
export const REFERENCE_SAMPLE_RATE = 24_000;

export type Span = { start: number; end: number };
export type Silence = { start: number; end: number };
export type Piece = { file: string; seconds: number; text: string };

/** The knobs of preparation, read from the Stack's settings (defaults in `settings.ts`), so a household can change them. */
export type PrepOptions = { silenceDb: number; minGapSeconds: number; minPieceSeconds: number; maxPieceSeconds: number; referenceMinSeconds: number; referenceMaxSeconds: number; neededSeconds: number };
export function prepOptions(values: Record<string, unknown> = settingValues()): PrepOptions {
  const number = (key: string, fallback: number): number => typeof values[key] === "number" && Number.isFinite(values[key]) ? values[key] as number : fallback;
  return {
    silenceDb: number("stack.voice.prep.silence_db", -35),
    minGapSeconds: number("stack.voice.prep.min_gap_seconds", 0.3),
    minPieceSeconds: number("stack.voice.prep.min_piece_seconds", 0.8),
    maxPieceSeconds: number("stack.voice.prep.max_piece_seconds", 12),
    referenceMinSeconds: number("stack.voice.prep.reference_min_seconds", 3),
    referenceMaxSeconds: number("stack.voice.prep.reference_max_seconds", 30),
    neededSeconds: number("stack.voice.training.min_clean_minutes", 10) * 60,
  };
}

/** The stretches of speech between silences, longest allowed `maxPieceSeconds` (a longer stretch is cut in equal parts). */
export function spansFromSilences(duration: number, silences: Silence[], options: Pick<PrepOptions, "minPieceSeconds" | "maxPieceSeconds">): Span[] {
  const raw: Span[] = [];
  let cursor = 0;
  for (const silence of [...silences].sort((a, b) => a.start - b.start)) {
    if (silence.start > cursor) raw.push({ start: cursor, end: silence.start });
    cursor = Math.max(cursor, silence.end);
  }
  if (cursor < duration) raw.push({ start: cursor, end: duration });
  const spans: Span[] = [];
  for (const span of raw) {
    const length = span.end - span.start;
    if (length < options.minPieceSeconds) continue;
    const parts = Math.max(1, Math.ceil(length / options.maxPieceSeconds));
    for (let i = 0; i < parts; i++) spans.push({ start: span.start + (length * i) / parts, end: span.start + (length * (i + 1)) / parts });
  }
  return spans;
}

/** Pieces for the reference: longest first until the next one would pass the longest allowed, then put back in recording order.
 * Null when the pieces with words cannot reach the shortest allowed. */
export function chooseReference(pieces: Piece[], options: Pick<PrepOptions, "referenceMinSeconds" | "referenceMaxSeconds">, gapSeconds = 0.25): Piece[] | null {
  const usable = pieces.filter((piece) => piece.text.trim() !== "");
  const picked: Piece[] = [];
  let total = 0;
  for (const piece of [...usable].sort((a, b) => b.seconds - a.seconds)) {
    const next = total + piece.seconds + (picked.length ? gapSeconds : 0);
    if (next <= options.referenceMaxSeconds) { picked.push(piece); total = next; }
  }
  if (total < options.referenceMinSeconds) return null;
  return usable.filter((piece) => picked.includes(piece));
}

/** What the household is told about the amount of clean speech. */
export function trainingAdvice(cleanSeconds: number, neededSeconds: number): { clean_seconds: number; needed_seconds: number; more_seconds: number; enough: boolean } {
  const clean = Math.round(cleanSeconds * 10) / 10;
  return { clean_seconds: clean, needed_seconds: neededSeconds, more_seconds: Math.max(0, Math.round(neededSeconds - clean)), enough: clean >= neededSeconds };
}

export interface PrepDeps {
  /** Any recording to a WAV at `rate` Hz, `channels` channels. */
  convert(input: string, output: string, rate: number, channels: 1 | 2, range?: Span): Promise<void>;
  /** The silences of a WAV, in seconds, and its length. */
  silences(wav: string, options: Pick<PrepOptions, "silenceDb" | "minGapSeconds">): Promise<{ duration: number; silences: Silence[] }>;
  /** Keeps only the voice of each stereo WAV; `null` when voice isolation is not installed. */
  isolate: ((inputs: string[], outputs: string[], signal?: AbortSignal) => Promise<void>) | null;
  /** The words of a 16 kHz mono WAV. */
  transcribe(wav: Uint8Array): Promise<string>;
  /** Joins WAV files (same format) with a short silence between them. */
  join(files: string[], output: string, gapSeconds: number, rate: number): Promise<void>;
}

export type PrepInput = { id: string; clips: { name: string; bytes: Uint8Array }[]; isolate: boolean; options?: PrepOptions };
export type PrepResult = {
  dataset: string; pieces: number; reference_seconds: number; reference_text: string;
  clean_seconds: number; needed_seconds: number; more_seconds: number; enough: boolean; isolated: boolean; skipped: number;
};

export async function prepareClips(input: PrepInput, deps: PrepDeps, signal?: AbortSignal): Promise<PrepResult> {
  const options = input.options ?? prepOptions();
  const root = join(VOICE_DATASETS_DIR(), input.id);
  rmSync(root, { recursive: true, force: true });
  const work = join(root, "work"), clips = join(root, "clips");
  mkdirSync(work, { recursive: true, mode: 0o700 }); mkdirSync(clips, { recursive: true, mode: 0o700 });
  try {
    // 1. Every recording as a 44.1 kHz stereo WAV (what isolation reads).
    const wide: string[] = [];
    for (const [index, clip] of input.clips.entries()) {
      const raw = join(work, `raw-${index}`), wav = join(work, `wide-${index}.wav`);
      writeFileSync(raw, clip.bytes);
      try { await deps.convert(raw, wav, 44_100, 2); wide.push(wav); } catch { /* an unreadable file is counted as skipped */ }
    }
    const skipped = input.clips.length - wide.length;
    // 2. Voice only, when asked and installed.
    let voices = wide, isolated = false;
    if (input.isolate && deps.isolate && wide.length) {
      const outs = wide.map((_, index) => join(work, `voice-${index}.wav`));
      await deps.isolate(wide, outs, signal);
      voices = outs; isolated = true;
    }
    // 3. Split at silences; the words of every piece from the recognizer.
    const pieces: Piece[] = [];
    let counter = 0;
    for (const voice of voices) {
      const { duration, silences } = await deps.silences(voice, options);
      for (const span of spansFromSilences(duration, silences, options)) {
        signal?.throwIfAborted();
        const small = join(work, `piece-${counter}.wav`), file = join(clips, `${String(counter).padStart(4, "0")}.wav`);
        await deps.convert(voice, small, 16_000, 1, span);
        const text = (await deps.transcribe(new Uint8Array(readFileSync(small)))).trim();
        rmSync(small, { force: true });
        if (!text) continue;
        await deps.convert(voice, file, TRAINING_SAMPLE_RATE, 1, span);
        pieces.push({ file, seconds: span.end - span.start, text });
        counter++;
      }
    }
    const clean = pieces.reduce((sum, piece) => sum + piece.seconds, 0);
    // 4. The reference: 3 to 30 s of the longest pieces with their exact words.
    const chosen = chooseReference(pieces, options);
    let referenceText = "", referenceSeconds = 0;
    if (chosen) {
      const parts: string[] = [];
      for (const [index, piece] of chosen.entries()) {
        const part = join(work, `ref-${index}.wav`);
        await deps.convert(piece.file, part, REFERENCE_SAMPLE_RATE, 1);
        parts.push(part);
      }
      await deps.join(parts, join(root, "reference.wav"), 0.25, REFERENCE_SAMPLE_RATE);
      referenceText = chosen.map((piece) => piece.text.replace(/\s+/g, " ")).join(" ");
      referenceSeconds = chosen.reduce((sum, piece) => sum + piece.seconds, 0) + 0.25 * (chosen.length - 1);
      writeFileSync(join(root, "reference.txt"), referenceText);
    }
    const advice = trainingAdvice(clean, options.neededSeconds);
    const result: PrepResult = { dataset: input.id, pieces: pieces.length, reference_seconds: Math.round(referenceSeconds * 10) / 10, reference_text: referenceText, ...advice, isolated, skipped };
    writeFileSync(join(root, "meta.json"), JSON.stringify({ ...result, created: new Date().toISOString() }));
    return result;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function readDataset(id: string): (PrepResult & { dir: string }) | null {
  if (!DATASET_ID.test(id)) return null;
  const dir = join(VOICE_DATASETS_DIR(), id);
  try { return { ...(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as PrepResult), dir }; } catch { return null; }
}
export function deleteDataset(id: string): boolean {
  if (!DATASET_ID.test(id) || !readDataset(id)) return false;
  rmSync(join(VOICE_DATASETS_DIR(), id), { recursive: true, force: true });
  return true;
}
export function datasetClipDir(id: string): string | null { const found = readDataset(id); return found ? join(found.dir, "clips") : null; }
export function datasetReferencePath(id: string): string | null { const found = readDataset(id); const file = found ? join(found.dir, "reference.wav") : ""; try { return statSync(file).isFile() ? file : null; } catch { return null; } }

/** The real steps: ffmpeg from the media toolbox, the engine's isolation worker, the speech-to-text role. */
export function realPrepDeps(transcribe: (wav: Uint8Array) => Promise<string>): PrepDeps {
  const ffmpeg = async (): Promise<string> => mediaDeps.toolbox.path("ffmpeg", () => {}, new AbortController().signal);
  const run = async (args: string[]): Promise<string> => {
    const child = Bun.spawn([await ffmpeg(), "-hide_banner", "-nostdin", "-y", "-protocol_whitelist", "file,concat", ...args], { stdout: "pipe", stderr: "pipe" });
    const [err] = await Promise.all([new Response(child.stderr).text(), new Response(child.stdout).text()]);
    if ((await child.exited) !== 0) throw new Error("ffmpeg failed");
    return err;
  };
  return {
    convert: async (input, output, rate, channels, range) => { await run(["-loglevel", "error", ...(range ? ["-ss", String(range.start), "-to", String(range.end)] : []), "-i", input, "-vn", "-ac", String(channels), "-ar", String(rate), "-c:a", "pcm_s16le", output]); },
    silences: async (wav, options) => {
      const log = await run(["-i", wav, "-af", `silencedetect=noise=${options.silenceDb}dB:d=${options.minGapSeconds}`, "-f", "null", "-"]);
      const duration = (() => { const found = /Duration: (\d+):(\d+):([\d.]+)/.exec(log); return found ? Number(found[1]) * 3600 + Number(found[2]) * 60 + Number(found[3]) : 0; })();
      const silences: Silence[] = []; let open: number | null = null;
      for (const line of log.split("\n")) {
        const start = /silence_start: (-?[\d.]+)/.exec(line); const end = /silence_end: (-?[\d.]+)/.exec(line);
        if (start) open = Math.max(0, Number(start[1]));
        if (end && open !== null) { silences.push({ start: open, end: Number(end[1]) }); open = null; }
      }
      if (open !== null) silences.push({ start: open, end: duration });
      return { duration, silences };
    },
    isolate: async (inputs, outputs, signal) => {
      const environment = await voiceTrainingEnvironment();
      if (!environment) throw new Error("Voice isolation is not installed.");
      const child = Bun.spawn([environment.python, "-s", environment.script, JSON.stringify({ action: "isolate", inputs, outputs })], { stdout: "pipe", stderr: "ignore", env: { ...process.env, TORCH_HOME: environment.torchHome, KMP_DUPLICATE_LIB_OK: "TRUE", OMP_NUM_THREADS: "2", HF_HUB_OFFLINE: "1" } });
      signal?.addEventListener("abort", () => child.kill(), { once: true });
      const out = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Error(/"event": "error", "message": "([^"]*)"/.exec(out)?.[1] ?? "Voice isolation failed.");
    },
    transcribe,
    join: async (files, output, gap, rate) => {
      const silence = `${output}.gap.wav`, list = `${output}.list`;
      await run(["-loglevel", "error", "-f", "lavfi", "-i", `anullsrc=r=${rate}:cl=mono`, "-t", String(gap), "-c:a", "pcm_s16le", silence]);
      writeFileSync(list, files.map((file, index) => `file '${file}'\n${index < files.length - 1 ? `file '${silence}'\n` : ""}`).join(""));
      try { await run(["-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-af", "loudnorm=I=-20", "-ar", String(rate), "-ac", "1", "-c:a", "pcm_s16le", output]); }
      finally { rmSync(silence, { force: true }); rmSync(list, { force: true }); }
    },
  };
}
export const __datasetsForTests = { list: (): string[] => { try { return readdirSync(VOICE_DATASETS_DIR()); } catch { return []; } } };
