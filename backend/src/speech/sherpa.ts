// The one adapter over sherpa-onnx-node (upstream's own binding of the
// prebuilt sherpa-onnx library, pinned exactly in package.json): a
// Moonshine recognizer as a Transcriber and Silero as a VoiceDetector.
// Loaded only inside the speech worker process, never by the daemon,
// so a native fault stays in the role's process.
import { existsSync } from "@/lib/fs";
import { join } from "node:path";
import { TARGET_SAMPLE_RATE } from "@/speech/audio";
import { VoiceDetectorMissingError, type Transcriber, type VoiceDetector } from "@/speech/session";
import { DIARIZATION_FILES, missingDiarizationFiles, type DiarizationFiles, type SpeakerTurn } from "@/speech/diarization";
import { SOUND_TAGGING_FILES, type AudioTagger, type SoundTaggingFiles } from "@/speech/soundTagging";

export const RUNTIME_NAME = "sherpa-onnx-node";

/** The Moonshine package the store extracts: four ONNX files and the
 * tokens, named as upstream ships them. */
export const MOONSHINE_FILES = { preprocessor: "preprocess.onnx", encoder: "encode.int8.onnx", uncachedDecoder: "uncached_decode.int8.onnx", cachedDecoder: "cached_decode.int8.onnx", tokens: "tokens.txt" } as const;
export const PARAKEET_FILES = { encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx", joiner: "joiner.int8.onnx", tokens: "tokens.txt" } as const;

// Silero scores 512-sample windows at 16 kHz; frames from the wire are
// any length, so the detector re-chunks them.
const VAD_WINDOW = 512;

interface SherpaResult { text: string; lang?: string; tokens?: string[]; timestamps?: number[]; ys_log_probs?: number[]; }
interface SherpaModule {
  OfflineRecognizer: new (config: unknown) => { createStream(hotwords?: string): SherpaStream; decodeAsync(stream: SherpaStream): Promise<void>; getResult(stream: SherpaStream): SherpaResult };
  OfflineSpeakerDiarization: new (config: unknown) => { sampleRate: number; process(samples: Float32Array): Array<{ start: number; end: number; speaker: number }> };
  SpeakerEmbeddingExtractor: new (config: unknown) => { dim: number; createStream(): SpeakerEmbeddingStream; compute(stream: SpeakerEmbeddingStream): Float32Array };
  AudioTagging: new (config: unknown) => { createStream(): SherpaStream; compute(stream: SherpaStream, topK?: number): Array<{ name: string; prob: number }> };
  Vad: new (config: unknown, bufferSizeInSeconds: number) => { acceptWaveform(samples: Float32Array): void; isDetected(): boolean; reset(): void; clear(): void };
}
interface SherpaStream { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void; }
interface SpeakerEmbeddingStream { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void; }

function loadModule(): SherpaModule {
  // A require, not an import: the addon and its dylibs load at call time
  // in the worker, and a test that imports this file never touches them.
  //
  // Left exactly as `require(RUNTIME_NAME)` on purpose, unmodified -
  // this line is not the problem. In isolation, inside a `bun build
  // --compile` binary containing only this file's own graph (session.ts,
  // audio.ts, nothing else), it resolves and embeds correctly:
  // sherpa-onnx-node's own addon-static-import.js (upstream's own
  // accommodation for exactly this - a bundler-visible literal
  // `require()` per platform/arch, each guarded by a try/catch so only
  // the one that actually exists on disk resolves) is what addon.js
  // tries first, before its own runtime-computed fallback paths that a
  // compiled binary can never see.
  //
  // It breaks once this same compiled binary ALSO contains the daemon's
  // own graph (`bun build backend/src/index.ts --compile`, the real
  // shape scripts/build-binary.sh produces) - confirmed a genuine Bun
  // bundler bug, not anything in this file or the daemon's own code: the
  // minimal repro is two files, this one's `require(RUNTIME_NAME)` plus
  // a SECOND, otherwise unrelated file anywhere else in the same build
  // containing ANY other `require()` call at all - even `require("node:
  // os")`, even one that only ever executes on Linux (service/
  // notify.ts's `bun:ffi` call, gated `process.platform !== "linux"` and
  // never reached on this machine) - and sherpa-onnx-node's own native
  // embedding silently fails to resolve at all, `error: Cannot find
  // package 'sherpa-onnx-node'`. Tried and ruled out: template-literal
  // vs plain-string require, `--external`, a true `await import()`
  // instead of `require()`, obfuscating the second require's own
  // specifier so it can't be statically read as a literal. None change
  // the outcome, which is why this is reported as a Bun issue
  // (getmaipai/stack#8) rather than patched around here - there is no
  // known workaround inside this file itself. The actual fix lives one
  // level up, in lib/supervisor.ts's speechWorkerCommand(): a compiled
  // daemon runs this worker through a real `bun`, against the vendored
  // source tree scripts/build-binary.sh ships beside the binary, never
  // as a re-invocation of the compiled binary itself - the exact shape
  // that hits this bug. This function stays untouched either way; a
  // real `bun run`, compiled daemon or not, resolves it correctly.
  return require(RUNTIME_NAME) as SherpaModule;
}

export function runtimeVersion(): string {
  return (require(`${RUNTIME_NAME}/package.json`) as { version: string }).version;
}

export function missingMoonshineFiles(dir: string): string[] {
  return Object.values(MOONSHINE_FILES).filter((file) => !existsSync(join(dir, file)));
}

export function missingParakeetFiles(dir: string): string[] {
  return Object.values(PARAKEET_FILES).filter((file) => !existsSync(join(dir, file)));
}

export function recognizerKind(dir: string): "moonshine" | "parakeet" {
  return existsSync(join(dir, PARAKEET_FILES.joiner)) ? "parakeet" : "moonshine";
}

/** The geometric mean of the token probabilities: near 1 for clear speech, well under it for a guess. Absent when the engine gives none. */
export function textConfidence(logProbs: readonly number[] | undefined): number | undefined {
  if (!logProbs?.length) return undefined;
  const mean = logProbs.reduce((sum, value) => sum + value, 0) / logProbs.length;
  return Number.isFinite(mean) ? Math.min(1, Math.max(0, Math.exp(mean))) : undefined;
}

function transcriber(recognizer: InstanceType<SherpaModule["OfflineRecognizer"]>): Transcriber & { transcribeTimed(samples: Float32Array, hotwords?: string): Promise<SherpaResult> } {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async transcribe(samples) {
      return (await this.transcribeScored!(samples)).text;
    },
    transcribeScored(samples) {
      const run = queue.then(async () => {
        const stream = recognizer.createStream();
        stream.acceptWaveform({ samples, sampleRate: TARGET_SAMPLE_RATE });
        await recognizer.decodeAsync(stream);
        const result = recognizer.getResult(stream);
        const confidence = textConfidence(result.ys_log_probs);
        return { text: result.text.trim(), ...(confidence === undefined ? {} : { confidence }) };
      });
      queue = run.catch(() => {});
      return run;
    },
    async transcribeTimed(samples, hotwords) {
      const stream = recognizer.createStream(hotwords);
      stream.acceptWaveform({ samples, sampleRate: TARGET_SAMPLE_RATE });
      await recognizer.decodeAsync(stream);
      return recognizer.getResult(stream);
    },
  };
}

export function loadMoonshine(dir: string, threads = 2): Transcriber {
  const missing = missingMoonshineFiles(dir);
  if (missing.length) throw new Error(`The Moonshine package at ${dir} is missing ${missing.join(", ")}.`);
  const sherpa = loadModule();
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: TARGET_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      moonshine: { preprocessor: join(dir, MOONSHINE_FILES.preprocessor), encoder: join(dir, MOONSHINE_FILES.encoder), uncachedDecoder: join(dir, MOONSHINE_FILES.uncachedDecoder), cachedDecoder: join(dir, MOONSHINE_FILES.cachedDecoder) },
      tokens: join(dir, MOONSHINE_FILES.tokens),
      numThreads: threads,
      provider: "cpu",
      debug: 0,
    },
  });
  return transcriber(recognizer);
}

export function loadParakeet(dir: string, threads = 2): Transcriber {
  const missing = missingParakeetFiles(dir);
  if (missing.length) throw new Error(`The Parakeet package at ${dir} is missing ${missing.join(", ")}.`);
  const sherpa = loadModule();
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: TARGET_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: join(dir, PARAKEET_FILES.encoder), decoder: join(dir, PARAKEET_FILES.decoder), joiner: join(dir, PARAKEET_FILES.joiner) },
      tokens: join(dir, PARAKEET_FILES.tokens), modelType: "nemo_transducer", numThreads: threads, provider: "cpu", debug: 0,
    },
  });
  return transcriber(recognizer);
}

export function loadSilero(modelPath: string): VoiceDetector {
  if (!existsSync(modelPath)) throw new VoiceDetectorMissingError(`The Silero VAD model is missing at ${modelPath}.`);
  const sherpa = loadModule();
  const vad = new sherpa.Vad({
    sileroVad: { model: modelPath, threshold: 0.5, minSilenceDuration: 0.1, minSpeechDuration: 0.1, windowSize: VAD_WINDOW, maxSpeechDuration: 30 },
    sampleRate: TARGET_SAMPLE_RATE,
    numThreads: 1,
    provider: "cpu",
    debug: 0,
  }, 60);
  let pending = new Float32Array(0);
  let voiced = false;
  return {
    push(samples) {
      const joined = new Float32Array(pending.length + samples.length);
      joined.set(pending);
      joined.set(samples, pending.length);
      let offset = 0;
      while (offset + VAD_WINDOW <= joined.length) {
        vad.acceptWaveform(joined.subarray(offset, offset + VAD_WINDOW));
        voiced = vad.isDetected();
        offset += VAD_WINDOW;
      }
      pending = joined.slice(offset);
      // The segments the detector keeps are never read here; dropping
      // them keeps its buffer flat.
      vad.clear();
      return voiced;
    },
    reset() {
      vad.reset();
      pending = new Float32Array(0);
      voiced = false;
    },
  };
}

export interface Diarizer { diarize(samples: Float32Array, numSpeakers?: number): SpeakerTurn[]; }
export interface SpeakerEmbedder { readonly dim: number; embed(samples: Float32Array): number[]; }
export function loadSpeakerEmbedder(embeddingPath: string, threads = 2): SpeakerEmbedder {
  if (!existsSync(embeddingPath)) throw new Error("The speaker embedding model is not installed.");
  const extractor = new (loadModule().SpeakerEmbeddingExtractor)({ model: embeddingPath, numThreads: threads, debug: 0, provider: "cpu" });
  return {
    dim: extractor.dim,
    embed(samples) {
      const stream = extractor.createStream();
      stream.acceptWaveform({ samples, sampleRate: TARGET_SAMPLE_RATE });
      return Array.from(extractor.compute(stream));
    },
  };
}
export function loadAudioTagger(files: SoundTaggingFiles, threads = 2): AudioTagger {
  if (!existsSync(files.model) || !existsSync(files.labels)) throw new Error("The sound tagging model files are not installed.");
  const sherpa = loadModule();
  const tagger = new sherpa.AudioTagging({ model: { zipformer: { model: files.model }, numThreads: threads, provider: "cpu", debug: 0 }, labels: files.labels });
  return { sampleRate: TARGET_SAMPLE_RATE, compute(samples, sampleRate) {
    const stream = tagger.createStream();
    stream.acceptWaveform({ samples, sampleRate });
    return tagger.compute(stream, 5).map((event) => ({ label: event.name, score: event.prob }));
  } };
}
/** pyannote segmentation plus a speaker embedding and fast clustering, all
 * on the CPU. `numSpeakers` fixes the count; without it the clusterer
 * decides from a distance threshold. */
export function loadDiarizer(dir: string, threads = 2): Diarizer {
  const missing = missingDiarizationFiles(dir);
  if (missing.length) throw new Error(`The speaker detection models at ${dir} are missing ${missing.join(", ")}.`);
  return loadDiarizerFiles({ segmentation: join(dir, DIARIZATION_FILES.segmentation), embedding: join(dir, DIARIZATION_FILES.embedding) }, threads);
}
/** The same, from the two installed files wherever the installer put them. */
export function loadDiarizerFiles(files: DiarizationFiles, threads = 2): Diarizer {
  const sherpa = loadModule();
  const make = (numClusters: number) => new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: files.segmentation }, numThreads: threads, debug: 0, provider: "cpu" },
    embedding: { model: files.embedding, numThreads: threads, debug: 0, provider: "cpu" },
    clustering: { numClusters, threshold: 0.5 },
    minDurationOn: 0.3,
    minDurationOff: 0.5,
  });
  const cache = new Map<number, ReturnType<typeof make>>();
  return {
    diarize(samples, numSpeakers) {
      const key = numSpeakers ?? -1;
      let engine = cache.get(key); if (!engine) { engine = make(key); cache.set(key, engine); }
      return engine.process(samples).map((turn) => ({ start: turn.start, end: turn.end, speaker: turn.speaker }));
    },
  };
}
