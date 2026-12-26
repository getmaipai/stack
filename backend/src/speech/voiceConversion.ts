import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { engineTagRoot } from "@/lib/store/layout";
import { isModelSelectable, listModels } from "@/lib/modelStore";
import { NO_ORT_TELEMETRY, uvVenvPath, ensureUvEnvironment, uvEnvironmentReady, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import { fetchModelFile } from "@/lib/download";
import { STACK_VOICE_CONVERSION_MODELS, VOICE_CONVERSION_ENGINE_REVISION } from "@/lib/modelCatalog";
import { log } from "@/lib/log";
import { extractArchive } from "@maipai/core/src/archive";
import workerAsset from "./voice_conversion_worker.py" with { type: "file" };
import trainingWorkerAsset from "./voice_training_worker.py" with { type: "file" };
import requirements from "./voice-conversion.darwin-arm64.requirements.txt" with { type: "file" };

export const VOICE_CONVERSION_NAME = "voice-conversion";
export const VOICE_CONVERSION_VERSION = "1.1.0";
export const VOICE_CONVERSION_CACHE_LIMIT = 1_000_000_000;
export const VOICE_CONVERSION_FILE_LIMIT = 500 * 1024 * 1024;
const root = () => engineTagRoot(VOICE_CONVERSION_NAME, VOICE_CONVERSION_VERSION);
const sourceHash = "a66d09f2063d4f6c4b95aacc5a9a2a22f44c7df5677d45d15449b4fe92c89ba1";
const spec = (): UvEnvironmentSpec => ({ name: VOICE_CONVERSION_NAME, version: VOICE_CONVERSION_VERSION, root: root(), requirements: process.platform === "darwin" && process.arch === "arm64" ? requirements : null, proof: join(uvVenvPath(root()), "lib/python3.12/site-packages/torch/__init__.py") });
/** The verified file of each pinned weight, keyed by pin id; a pin with no verified record on disk is absent. */
function pinFiles(): Map<string, string> {
  const ids = new Set(STACK_VOICE_CONVERSION_MODELS.map((pin) => pin.id));
  return new Map(listModels().filter((model) => ids.has(model.id) && isModelSelectable(model) && !!model.modelPath).map((model) => [model.id, model.modelPath!]));
}
export const voiceConversionInstalled = (): boolean => testDeps ? testDeps.installed() : uvEnvironmentReady(spec()) && existsSync(join(root(), "source/rvc/infer/infer.py")) && existsSync(join(root(), "source/logs/mute")) && existsSync(join(root(), "source/assets/config_template.json")) && pinFiles().size === STACK_VOICE_CONVERSION_MODELS.length;

/** Put each pinned weight where the engine source looks for it (`rvc/models/…`, the pin's path under `Resources/`). */
function linkWeights(source: string): void {
  const files = pinFiles();
  for (const pin of STACK_VOICE_CONVERSION_MODELS) {
    const relative = pin.download!.hub_file!.replace(/^Resources\//, "");
    const target = join(source, "rvc/models", relative);
    mkdirSync(join(target, ".."), { recursive: true });
    rmSync(target, { force: true });
    symlinkSync(files.get(pin.id)!, target);
  }
}
export async function ensureVoiceConversionEnvironment(on: (stage: string) => void = () => {}, signal?: AbortSignal): Promise<void> {
  mkdirSync(join(root(), "source"), { recursive: true });
  if (!existsSync(join(root(), "source/rvc/infer/infer.py")) || !existsSync(join(root(), "source/logs/mute")) || !existsSync(join(root(), "source/assets/config_template.json"))) {
    const response = await fetchModelFile(`https://codeload.github.com/IAHispano/Applio/tar.gz/${VOICE_CONVERSION_ENGINE_REVISION}`, {}, signal, "engine.download");
    if (!response.ok) throw new Error("Pinned voice conversion source could not be fetched.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== sourceHash) throw new Error("Pinned voice conversion source failed verification.");
    const archive = join(root(), "applio.tar.gz"); writeFileSync(archive, bytes);
    const extracted = join(root(), "source-extracted"); rmSync(extracted, { recursive: true, force: true }); await extractArchive(archive, extracted); rmSync(archive, { force: true });
    const copy = async (from: string, to: string): Promise<void> => { const st = statSync(from); if (st.isDirectory()) { mkdirSync(to, { recursive: true }); for (const name of readdirSync(from)) await copy(join(from, name), join(to, name)); } else await Bun.write(to, Bun.file(from)); };
    await copy(join(extracted, "rvc"), join(root(), "source/rvc"));
    // Training reads the engine's silent sample clips from `logs/` beside `rvc/`.
    for (const name of ["mute", "mute_spin", "mute_spin-v2"]) await copy(join(extracted, "logs", name), join(root(), "source/logs", name));
    await copy(join(extracted, "assets/config_template.json"), join(root(), "source/assets/config_template.json"));
    rmSync(extracted, { recursive: true, force: true });
  }
  await ensureUvEnvironment(spec(), on, { signal });
}
/** Everything a training or isolation worker needs: the environment's Python, the engine source and the pinned weights it reads. Null when the engine is not installed. */
export type VoiceTrainingEnvironment = { python: string; script: string; source: string; pretrainG: string; pretrainD: string; torchHome: string };
export async function voiceTrainingEnvironment(): Promise<VoiceTrainingEnvironment | null> {
  if (!voiceConversionInstalled()) return null;
  const source = join(root(), "source"); linkWeights(source);
  const files = pinFiles();
  const script = join(root(), "voice_training_worker.py"); writeFileSync(script, await Bun.file(trainingWorkerAsset).text());
  // The voice-isolation weights keep the file name the library checks against its own hash prefix.
  const torchHome = join(root(), "torch-home"), checkpoints = join(torchHome, "hub/checkpoints"); mkdirSync(checkpoints, { recursive: true });
  const demucs = join(checkpoints, "955717e8-8726e21a.th"); rmSync(demucs, { force: true }); symlinkSync(files.get("voice-conversion-demucs")!, demucs);
  return { python: join(uvVenvPath(root()), "bin/python"), script, source, torchHome, pretrainG: files.get("voice-conversion-train-g40k")!, pretrainD: files.get("voice-conversion-train-d40k")! };
}
export type ConversionArgs = { indexRate: number; protect: number; pitch: number; indexUrl?: string };
export interface VoiceConversionDeps { installed(): boolean; convert(audio: Uint8Array, args: ConversionArgs): Promise<Uint8Array>; }
let testDeps: VoiceConversionDeps | null = null;
export function __setVoiceConversionForTests(deps: VoiceConversionDeps | null): void { testDeps = deps; }
async function downloadCapped(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetchModelFile(url, {}, signal, "model.download");
  if (!res.ok) throw new Error("Voice file download failed.");
  const len = Number(res.headers.get("content-length") ?? 0); if (len > VOICE_CONVERSION_FILE_LIMIT) throw new Error("Voice file exceeds 500 MB.");
  const bytes = new Uint8Array(await res.arrayBuffer()); if (bytes.length > VOICE_CONVERSION_FILE_LIMIT) throw new Error("Voice file exceeds 500 MB."); return bytes;
}
const cacheRoot = () => join(root(), "cache");
/** The file at `url`, kept on disk under the hash of its bytes; returns that path. The oldest files go when the cache is over its limit. */
async function cached(url: string, extension: "pth" | "index", signal?: AbortSignal): Promise<string> {
  const bytes = await downloadCapped(url, signal); const dir = cacheRoot(); mkdirSync(dir, { recursive: true });
  // The engine tells a model from an index by the file's extension.
  const path = join(dir, `${createHash("sha256").update(bytes).digest("hex")}.${extension}`); if (!existsSync(path)) writeFileSync(path, bytes);
  const files = readdirSync(dir).map((name) => join(dir, name)).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
  let total = files.reduce((sum, file) => sum + statSync(file).size, 0);
  for (const file of files) if (total > VOICE_CONVERSION_CACHE_LIMIT && file !== path) { total -= statSync(file).size; rmSync(file, { force: true }); }
  return path;
}

/** One long-lived worker: the models load once, jobs go one at a time, and it exits after five idle minutes. */
const JOB_TIMEOUT_MS = 90_000, IDLE_MS = 300_000;
type Worker = { send(job: Record<string, unknown>): Promise<{ ok: boolean }>; kill(): void };
let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let queue: Promise<unknown> = Promise.resolve();

export function stopVoiceConversionWorker(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null; worker?.kill(); worker = null;
}

async function startWorker(): Promise<Worker> {
  const source = join(root(), "source"); linkWeights(source);
  const script = join(root(), "voice_conversion_worker.py");
  writeFileSync(script, await Bun.file(workerAsset).text());
  const child = Bun.spawn([join(uvVenvPath(root()), "bin/python"), "-s", script, source], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, KMP_DUPLICATE_LIB_OK: "TRUE", OMP_NUM_THREADS: "1", PYTORCH_ENABLE_MPS_FALLBACK: "1", HF_HUB_OFFLINE: "1", ...NO_ORT_TELEMETRY } });
  const reader = child.stdout.getReader(); const decoder = new TextDecoder(); let buffered = "";
  const nextMessage = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) { const line = buffered.slice(0, at); buffered = buffered.slice(at + 1); if (line.startsWith("{")) return JSON.parse(line) as Record<string, unknown>; continue; }
      const { value, done } = await reader.read(); if (done) throw new Error("Voice conversion worker stopped.");
      buffered += decoder.decode(value, { stream: true });
    }
  };
  const within = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Voice conversion worker timed out.")), JOB_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  try { if (!(await within(nextMessage())).ready) throw new Error("Voice conversion worker did not start."); }
  catch (error) { child.kill(); throw error; }
  return {
    send: (job) => within((async () => { child.stdin.write(`${JSON.stringify(job)}\n`); await child.stdin.flush(); return await nextMessage() as { ok: boolean }; })()),
    kill: () => child.kill(),
  };
}

async function runJob(audio: Uint8Array, model: string, index: string | null, args: ConversionArgs): Promise<Uint8Array> {
  const run = join(root(), "run"); mkdirSync(run, { recursive: true });
  const input = join(run, `${randomUUID()}.wav`), output = join(run, `${randomUUID()}.wav`); writeFileSync(input, audio);
  if (idleTimer) clearTimeout(idleTimer);
  try {
    worker ??= await startWorker();
    const result = await worker.send({ id: "speech", input, output, model, index, index_rate: args.indexRate, protect: args.protect, pitch: args.pitch });
    if (!result.ok) throw new Error("Voice conversion failed.");
    return new Uint8Array(await Bun.file(output).arrayBuffer());
  } catch (error) {
    // A worker that died or stalled is not reused; a refused job leaves it running.
    if ((error as Error).message !== "Voice conversion failed.") stopVoiceConversionWorker();
    throw error;
  } finally {
    rmSync(input, { force: true }); rmSync(output, { force: true });
    if (worker) idleTimer = setTimeout(stopVoiceConversionWorker, IDLE_MS);
  }
}

export async function convertSpeech(audio: Uint8Array, modelUrl: string, args: ConversionArgs, signal?: AbortSignal): Promise<Uint8Array> {
  if (testDeps) { if (!testDeps.installed()) throw new Error("Voice conversion is not installed."); return testDeps.convert(audio, args); }
  if (!voiceConversionInstalled()) throw new Error("Voice conversion is not installed.");
  const model = await cached(modelUrl, "pth", signal); const index = args.indexUrl ? await cached(args.indexUrl, "index", signal) : null;
  const job = queue.then(() => runJob(audio, model, index, args));
  queue = job.catch(() => undefined);
  return job;
}
export function logConversionFallback(status: "failed" | "unavailable"): void { log(JSON.stringify({ event: "speech.voice_conversion", status })); }
