import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mapTagsToVoiceTone, VOICE_TONE_CLASSES, type VoiceToneName } from "@/speech/voiceTone";
import { vocalEffort, type VocalEffort } from "@/speech/vocalEffort";
import { tagSounds, type AudioTag, type AudioTagger } from "@/speech/soundTagging";

export interface VoiceBenchClip {
  file: string;
  cues: VoiceToneName[];
  effort: VocalEffort;
  distance_m: number;
  mic: string;
}
export interface VoiceCueTagger { score(clip: VoiceBenchClip): Promise<Array<{ cue: VoiceToneName; score: number }>>; }
export interface VoiceCueMetric {
  distance_m: number; mic: string; positives: number; true_positives: number; negatives: number; false_positives: number;
  recall: number; false_rate: number;
}
export interface VoiceCueResult { cue: VoiceToneName; metrics: VoiceCueMetric[]; best_threshold: number; threshold_recall: number; threshold_false_rate: number; verdict: "PASS" | "FAIL"; }
export interface VoiceCueBenchReport { cues: VoiceCueResult[]; text: string; }

const DEFAULT_THRESHOLDS = Array.from({ length: 19 }, (_, i) => Number(((i + 1) * 0.05).toFixed(2)));

export async function runVoiceCueBench(clips: VoiceBenchClip[], tagger: VoiceCueTagger, thresholds = DEFAULT_THRESHOLDS): Promise<VoiceCueBenchReport> {
  const scored = await Promise.all(clips.map(async (clip) => ({ clip, tags: await tagger.score(clip) })));
  const cues = VOICE_TONE_CLASSES.map(({ tone }) => {
    const metricAt = (threshold: number, distance: number, mic?: string): VoiceCueMetric => {
      const group = scored.filter(({ clip }) => clip.distance_m === distance && (mic === undefined || clip.mic === mic));
      let positives = 0, true_positives = 0, negatives = 0, false_positives = 0;
      for (const { clip, tags } of group) {
        const expected = clip.cues.includes(tone);
        const predicted = (tags.find((item) => item.cue === tone)?.score ?? 0) >= threshold;
        if (expected) { positives++; if (predicted) true_positives++; }
        else { negatives++; if (predicted) false_positives++; }
      }
      return { distance_m: distance, mic: mic ?? "all", positives, true_positives, negatives, false_positives,
        recall: positives ? true_positives / positives : 0, false_rate: negatives ? false_positives / negatives : 0 };
    };
    const best = thresholds.map((threshold) => ({ threshold, metric: metricAt(threshold, 1) }))
      .sort((a, b) => Number(b.metric.recall >= 0.7 && b.metric.false_rate <= 0.05) - Number(a.metric.recall >= 0.7 && a.metric.false_rate <= 0.05)
        || (b.metric.recall - a.metric.recall) || (a.metric.false_rate - b.metric.false_rate) || b.threshold - a.threshold)[0]!;
    const metrics = [...new Set(scored.map(({ clip }) => clip.distance_m))].sort((a, b) => a - b)
      .flatMap((distance) => [...new Set(scored.filter(({ clip }) => clip.distance_m === distance).map(({ clip }) => clip.mic))].sort()
        .map((mic) => metricAt(best.threshold, distance, mic)));
    return { cue: tone, metrics, best_threshold: best.threshold, threshold_recall: best.metric.recall, threshold_false_rate: best.metric.false_rate,
      verdict: best.metric.recall >= 0.7 && best.metric.false_rate <= 0.05 ? "PASS" as const : "FAIL" as const };
  });
  const lines = ["Voice cue bench (current production threshold 0.40)"];
  for (const result of cues) {
    lines.push(`\n${result.cue}`);
    for (const metric of result.metrics) lines.push(`  ${metric.distance_m} m, ${metric.mic}: recall ${(metric.recall * 100).toFixed(1)}% (${metric.true_positives}/${metric.positives}), false rate ${(metric.false_rate * 100).toFixed(1)}% (${metric.false_positives}/${metric.negatives})`);
    lines.push(`  Best threshold sweep: ${result.best_threshold.toFixed(2)} (1 m recall ${(result.threshold_recall * 100).toFixed(1)}%, false rate ${(result.threshold_false_rate * 100).toFixed(1)}%)`);
    lines.push(`Verdict: ${result.verdict} ${result.cue}`);
  }
  return { cues, text: lines.join("\n") };
}

interface LabelFile { file: string; cues: VoiceToneName[]; effort: VocalEffort; distance_m: number; mic: string; }
interface LabelsJson { clips?: LabelFile[]; file?: string; cues?: VoiceToneName[]; effort?: VocalEffort; distance_m?: number; mic?: string; }

export async function loadVoiceBenchClips(folder: string): Promise<VoiceBenchClip[]> {
  const root = resolve(folder);
  const entries = await readdir(root, { withFileTypes: true });
  const labelsPath = join(root, "labels.json");
  const clips: VoiceBenchClip[] = [];
  try {
    const raw = JSON.parse(await readFile(labelsPath, "utf8")) as LabelsJson | LabelFile[];
    const rows: LabelFile[] = Array.isArray(raw) ? raw : raw.clips ?? (raw.file ? [raw as LabelFile] : []);
    for (const row of rows) clips.push({ ...row, file: resolve(root, row.file) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    for (const entry of entries) if (entry.isFile() && entry.name.toLowerCase().endsWith(".wav")) {
      const path = join(root, entry.name);
      const sidecar = `${path}.json`;
      const data = JSON.parse(await readFile(sidecar, "utf8")) as Omit<LabelFile, "file"> & { file?: string };
      clips.push({ ...data, file: path });
    }
  }
  if (!clips.length) throw new Error(`No labeled WAV clips found in ${root}`);
  return clips;
}

function decodeWav(bytes: Buffer): { pcm: Float32Array; sampleRate: number } {
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") throw new Error("Expected a RIFF/WAVE file");
  let offset = 12, format = 0, channels = 0, sampleRate = 0, bits = 0, data: Buffer | undefined;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4), size = bytes.readUInt32LE(offset + 4), start = offset + 8;
    if (id === "fmt ") { format = bytes.readUInt16LE(start); channels = bytes.readUInt16LE(start + 2); sampleRate = bytes.readUInt32LE(start + 4); bits = bytes.readUInt16LE(start + 14); }
    if (id === "data") data = bytes.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
  if (!data || channels < 1 || !sampleRate || ![16, 24, 32].includes(bits) || ![1, 3].includes(format)) throw new Error("Unsupported WAV encoding; expected PCM 16/24/32-bit or float32");
  const bytesPerSample = bits / 8, frames = Math.floor(data.length / (bytesPerSample * channels)), pcm = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sample = 0;
    for (let channel = 0; channel < channels; channel++) {
      const at = (frame * channels + channel) * bytesPerSample;
      if (format === 3) sample += data.readFloatLE(at);
      else if (bits === 16) sample += data.readInt16LE(at) / 32768;
      else if (bits === 24) { let n = data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16); if (n & 0x800000) n |= 0xff000000; sample += n / 8388608; }
      else sample += data.readInt32LE(at) / 2147483648;
    }
    pcm[frame] = sample / channels;
  }
  return { pcm, sampleRate };
}

export function createVoiceCueTagger(tagger: AudioTagger, readClip: (path: string) => Promise<Buffer> = (path) => readFile(path)): VoiceCueTagger {
  return { async score(clip) {
    const { pcm, sampleRate } = decodeWav(await readClip(clip.file));
    const effort = vocalEffort(pcm, sampleRate);
    const tags: AudioTag[] = tagSounds(pcm, sampleRate, tagger);
    return mapTagsToVoiceTone(tags, effort).cues;
  } };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const folder = args[0];
  if (!folder) throw new Error(`Usage: bun run scripts/bench/voice-tone/run.ts <wav-folder> [--tagger <module-path>]`);
  const taggerArg = args.indexOf("--tagger");
  if (taggerArg < 0 || !args[taggerArg + 1]) throw new Error("Provide --tagger with a module exporting createTagger(): AudioTagger");
  const taggerPath = args[taggerArg + 1]!;
  const modulePath = resolve(taggerPath);
  const module = await import(pathToFileURL(modulePath).href) as { createTagger: () => Promise<AudioTagger> | AudioTagger };
  const report = await runVoiceCueBench(await loadVoiceBenchClips(folder), createVoiceCueTagger(await module.createTagger()));
  process.stdout.write(`${report.text}\n`);
}

if (import.meta.main) main().catch((error) => { process.stderr.write(`${basename(process.argv[1] ?? "run.ts")}: ${String(error)}\n`); process.exitCode = 1; });
