// Converter training for a made voice: a job that turns a prepared dataset (clipPrep.ts) into a speech-conversion model and index,
// stored in the Stack's models directory. The model-specific steps run in the voice-conversion engine's worker; this file holds
// the generic parts: the job, its progress, its limits (all settings) and where the result is kept.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { modelsDir, dataDir } from "@/lib/paths";
import { registerJobRunner, type Job, type JobProgress } from "@/lib/jobs";
import { settingValues } from "@/settings";
import { voiceTrainingEnvironment, type VoiceTrainingEnvironment } from "@/speech/voiceConversion";
import { datasetClipDir, readDataset, TRAINING_SAMPLE_RATE } from "@/speech/clipPrep";

export const VOICE_TRAIN_JOB_KIND = "voice_training";
export const CONVERTERS_DIR = () => join(modelsDir, "voice-converters");
const PEAK_BYTES = 6 * 1024 * 1024 * 1024;
/** Each step's share of the progress bar: the learning rounds are nearly all of the time. */
const PHASES: Record<string, [number, number]> = { preprocess: [0, 5], extract: [5, 15], train: [15, 95], index: [95, 100] };
export const PHASE_LABELS: Record<string, string> = { preprocess: "Cutting the speech into pieces", extract: "Measuring the voice", train: "Learning the voice", index: "Building the voice index" };

export type TrainingOptions = { epochs: number; saveEvery: number; batchSize: number; maxHours: number; cores: number };
export function trainingOptions(values: Record<string, unknown> = settingValues()): TrainingOptions {
  const number = (key: string, fallback: number): number => typeof values[key] === "number" && Number.isFinite(values[key]) ? values[key] as number : fallback;
  return { epochs: number("stack.voice.training.epochs", 100), saveEvery: number("stack.voice.training.save_every", 20), batchSize: number("stack.voice.training.batch_size", 4), maxHours: number("stack.voice.training.max_hours", 6), cores: 4 };
}

export type WorkerMessage = { event: "phase"; phase: string } | { event: "progress"; phase: string; fraction: number } | { event: "done"; checkpoints?: { epoch: number; file: string }[]; index?: string } | { event: "error"; message: string };
export interface TrainingDeps {
  environment(): Promise<VoiceTrainingEnvironment | null>;
  /** Runs the engine's training for one job and reports each message; resolves with the finished checkpoints and index. */
  run(job: { work: string; dataset: string; options: TrainingOptions; environment: VoiceTrainingEnvironment }, on: (message: WorkerMessage) => void, signal: AbortSignal): Promise<{ checkpoints: { epoch: number; file: string }[]; index: string }>;
}

const realRun: TrainingDeps["run"] = async ({ work, dataset, options, environment }, on, signal) => {
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const payload = { action: "train", source: environment.source, work, name: "voice", dataset, sample_rate: TRAINING_SAMPLE_RATE, epochs: options.epochs, save_every: options.saveEvery, batch_size: options.batchSize, pretrain_g: environment.pretrainG, pretrain_d: environment.pretrainD, cores: options.cores };
  const child = Bun.spawn([environment.python, "-s", environment.script, JSON.stringify(payload)], { stdout: "pipe", stderr: "ignore", env: { ...process.env, TORCH_HOME: environment.torchHome, HF_HUB_OFFLINE: "1", KMP_DUPLICATE_LIB_OK: "TRUE", PYTORCH_ENABLE_MPS_FALLBACK: "1" } });
  const stop = (): void => { child.kill(); };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const reader = child.stdout.getReader(); const decoder = new TextDecoder(); let buffered = ""; let finished: { checkpoints: { epoch: number; file: string }[]; index: string } | null = null; let failure = "";
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buffered += decoder.decode(value, { stream: true });
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at); buffered = buffered.slice(at + 1);
        if (!line.startsWith("{")) continue;
        let message: WorkerMessage; try { message = JSON.parse(line) as WorkerMessage; } catch { continue; }
        on(message);
        if (message.event === "done" && message.checkpoints && message.index) finished = { checkpoints: message.checkpoints, index: message.index };
        if (message.event === "error") failure = message.message;
      }
    }
    const code = await child.exited;
    if (signal.aborted) throw new Error("Training was stopped.");
    if (code !== 0 || !finished) throw new Error(failure || "Training stopped before it finished.");
    return finished;
  } finally { signal.removeEventListener("abort", stop); child.kill(); }
};
export const __realTrainingRunForTests = realRun;
const realDeps: TrainingDeps = { environment: voiceTrainingEnvironment, run: realRun };
let deps: TrainingDeps = realDeps;
export function __setVoiceTrainingForTests(fake: TrainingDeps | null): void { deps = fake ?? realDeps; }

const stages = new Map<string, string>(); const failures = new Map<string, string>();
export const trainingStage = (id: string): string | null => stages.get(id) ?? null;
export const trainingFailure = (id: string): string | null => failures.get(id) ?? null;
const remember = (map: Map<string, string>, key: string, value: string): void => { map.set(key, value); if (map.size > 200) map.delete(map.keys().next().value as string); };

export type TrainedConverter = { job: string; epochs: number; checkpoints: { epoch: number }[]; bytes: number; created: string };
export const converterDir = (job: string): string => join(CONVERTERS_DIR(), job);
export function readConverter(job: string): TrainedConverter | null {
  if (!/^job-[0-9a-f-]{36}$/.test(job)) return null;
  try { return JSON.parse(readFileSync(join(converterDir(job), "meta.json"), "utf8")) as TrainedConverter; } catch { return null; }
}
/** The finished model file: the last checkpoint, or the named one. */
export function converterFile(job: string, kind: "model" | "index", epoch?: number): string | null {
  const meta = readConverter(job); if (!meta) return null;
  const file = kind === "index" ? join(converterDir(job), "model.index") : epoch === undefined ? join(converterDir(job), "model.pth") : join(converterDir(job), "checkpoints", `${epoch}.pth`);
  try { return statSync(file).isFile() ? file : null; } catch { return null; }
}
export function deleteConverter(job: string): boolean { if (!readConverter(job)) return false; rmSync(converterDir(job), { recursive: true, force: true }); return true; }
export function listConverters(): TrainedConverter[] {
  try { return readdirSync(CONVERTERS_DIR()).map((id) => readConverter(id)).filter((entry): entry is TrainedConverter => entry !== null); } catch { return []; }
}

const hoursMessage = (hours: number): string => `Training ran longer than ${hours} hours and was stopped. Raise stack.voice.training.max_hours to allow more.`;
async function run(job: Job, signal: AbortSignal, update: JobProgress): Promise<unknown> {
  const input = job.input as { dataset?: string } | null;
  const dataset = input?.dataset ? readDataset(input.dataset) : null;
  if (!dataset || !datasetClipDir(dataset.dataset)) throw new Error("The prepared clips were not found. Prepare them again.");
  const environment = await deps.environment();
  if (!environment) throw new Error("Voice training is not installed. Install the speech conversion engine, then try again.");
  const options = trainingOptions();
  const work = join(dataDir, "voice-training", job.id);
  rmSync(work, { recursive: true, force: true });
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.maxHours * 3_600_000);
  const merged = AbortSignal.any([signal, deadline.signal]);
  try {
    update({ status: PHASE_LABELS.preprocess, percent: 0 });
    const finished = await deps.run({ work, dataset: datasetClipDir(dataset.dataset)!, options, environment }, (message) => {
      if (message.event === "phase") { remember(stages, job.id, PHASE_LABELS[message.phase] ?? message.phase); update({ status: PHASE_LABELS[message.phase] ?? message.phase, percent: PHASES[message.phase]?.[0] ?? 0 }); }
      if (message.event === "progress") { const [from, to] = PHASES[message.phase] ?? [0, 100]; update({ percent: Math.round(from + (to - from) * Math.min(Math.max(message.fraction, 0), 1)) }); }
    }, merged);
    if (deadline.signal.aborted && !signal.aborted) throw new Error(hoursMessage(options.maxHours));
    const target = converterDir(job.id); rmSync(target, { recursive: true, force: true }); mkdirSync(join(target, "checkpoints"), { recursive: true, mode: 0o700 });
    for (const checkpoint of finished.checkpoints) copyFileSync(checkpoint.file, join(target, "checkpoints", `${checkpoint.epoch}.pth`));
    const last = finished.checkpoints[finished.checkpoints.length - 1]!;
    copyFileSync(last.file, join(target, "model.pth")); copyFileSync(finished.index, join(target, "model.index"));
    const meta: TrainedConverter = { job: job.id, epochs: last.epoch, checkpoints: finished.checkpoints.map((entry) => ({ epoch: entry.epoch })), bytes: statSync(join(target, "model.pth")).size + statSync(join(target, "model.index")).size, created: new Date().toISOString() };
    writeFileSync(join(target, "meta.json"), JSON.stringify(meta));
    update({ status: "Done", percent: 100 });
    return meta;
  } catch (error) {
    const hours = deadline.signal.aborted && !signal.aborted;
    if (!signal.aborted) remember(failures, job.id, hours ? hoursMessage(options.maxHours) : error instanceof Error ? error.message : "Training failed.");
    throw hours ? new Error(hoursMessage(options.maxHours)) : error;
  } finally { clearTimeout(timer); rmSync(work, { recursive: true, force: true }); }
}
export function registerVoiceTrainingJobs(): void { registerJobRunner(VOICE_TRAIN_JOB_KIND, run, { generator: { role: "music", memory: () => ({ requestedBytes: PEAK_BYTES, measuredPeakBytes: PEAK_BYTES, engine: "voice-training" }) } }); }
