// Splits a short clip of overlapping speech into two voices with a warm
// worker, says how much of the clip each voice holds, and scores each voice
// against reference speaker embeddings.
// Audio, embeddings and scores stay in memory and are never logged.
//
// Until the Voice separation part is installed the route answers 503
// `not_installed`. The worker itself is in worker.ts.
import { admit, release, touch, setWarmWorkerUnload, type GovernorHandle } from "@/lib/governor";
import { log } from "@/lib/log";
import { requestRole } from "@/lib/supervisor";
import { ROLE_IDS, ROLES } from "@/roles";
import { decodeWave, rms, toRecognizerRate, TARGET_SAMPLE_RATE, type DecodedWave } from "@/speech/audio";
import { SPEAKER_EMBEDDING_PATH } from "@/speech/server";
import { ensureVoiceSeparateEnvironment, spawnVoiceSeparateWorker, voiceSeparateCheckpoint, voiceSeparateEnvironmentReady, voiceSeparateSupported, VOICE_SEPARATE_MODEL_ID, VOICE_SEPARATE_NAME } from "@/separate/worker";

export const VOICE_SEPARATE_WORKER_ID = VOICE_SEPARATE_NAME;
export const VOICE_SEPARATE_MIN_SECONDS = 1;
export const VOICE_SEPARATE_MAX_SECONDS = 15;
/** 15 s of 16 kHz 16-bit mono WAV is 640,060 base64 characters; this leaves a margin. Longer strings are refused unread. */
export const VOICE_SEPARATE_MAX_BASE64_CHARS = 1_000_000;
const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 48_000;
/** The peak footprint of a 15 second clip on MPS (M5 Max, 2027-01-01); an idle warm worker holds about 0.6 GB. */
const ESTIMATED_BYTES = 3_700_000_000;
const MAX_REFERENCES = 8;
/** The TitaNet small speaker vector's length. */
const SPEAKER_EMBEDDING_DIM = 192;
/** Below this level a stream is silence, and a speaker vector of it means nothing. */
const SILENCE_RMS = 0.001;
const idleMs = (): number => Number(process.env.VOICE_SEPARATE_IDLE_MS ?? 120_000);

export class VoiceSeparateError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

export type VoiceSeparateReply = { ok: boolean; streams?: Float32Array[]; ms?: number };
export interface VoiceSeparateWorker {
  /** 16 kHz mono samples in; two streams of the same rate out. */
  request(samples: Float32Array): Promise<VoiceSeparateReply>;
  kill(): void;
  exited: Promise<number>;
}
export interface VoiceSeparateDeps {
  installed(): boolean;
  ensureEnvironment(): Promise<void>;
  hold(signal?: AbortSignal): Promise<{ release(): void } | string>;
  spawn(): Promise<VoiceSeparateWorker>;
  /** The speaker vector of one WAV, or null when it cannot be embedded. */
  embed(wavBase64: string, signal?: AbortSignal): Promise<number[] | null>;
  embeddingDim: number;
  log(message: string): void;
}
export interface SeparatedStream { audio_base64: string; score: number | null; share: number }
/** The request's speaker vectors: one, or 1 to 8 in `many`. Not both. */
export interface VoiceReferences { one?: unknown[]; many?: unknown[][] }
export interface VoiceSeparation { model_id: string; sample_rate: 16000; streams: [SeparatedStream, SeparatedStream]; ms: number }

const badAudio = () => new VoiceSeparateError("bad_audio", "Send audio_base64 containing a 16-bit PCM WAV, or raw 16 kHz mono s16le PCM.", 400);

const tooLong = () => new VoiceSeparateError("too_long", "Audio must be 15 seconds or shorter. Trim the clip and try again.", 413);

function checkDuration(seconds: number): void {
  if (seconds > VOICE_SEPARATE_MAX_SECONDS) throw tooLong();
  if (!(seconds >= VOICE_SEPARATE_MIN_SECONDS)) throw new VoiceSeparateError("too_short", "Audio must contain at least one second of speech-length audio.", 422);
}

function samplesOf(audioBase64: string): Float32Array {
  if (audioBase64.length > VOICE_SEPARATE_MAX_BASE64_CHARS) throw tooLong();
  // Whitespace is removed first, so the check is one pass with nothing to backtrack over.
  const text = audioBase64.replace(/\s+/g, "");
  if (!text || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw badAudio();
  const bytes = new Uint8Array(Buffer.from(text, "base64"));
  let samples: Float32Array;
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF") {
    let wave: DecodedWave;
    try { wave = decodeWave(bytes); } catch { throw badAudio(); }
    // The declared rate and the length it implies are checked before resampling, which allocates by them.
    if (!(wave.sampleRate >= MIN_SAMPLE_RATE && wave.sampleRate <= MAX_SAMPLE_RATE)) throw badAudio();
    checkDuration(wave.samples.length / wave.sampleRate);
    samples = toRecognizerRate(wave);
  } else {
    if (bytes.length === 0 || bytes.length % 2) throw badAudio();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  checkDuration(samples.length / TARGET_SAMPLE_RATE);
  return samples;
}

function wavBase64(samples: Float32Array): string {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write("RIFF", 0); out.writeUInt32LE(out.length - 8, 4); out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(TARGET_SAMPLE_RATE, 24); out.writeUInt32LE(TARGET_SAMPLE_RATE * 2, 28);
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write("data", 36); out.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767) || 0, 44 + i * 2);
  return out.toString("base64");
}

const length = (v: number[]) => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));

function cosine(a: number[], b: number[]): number | null {
  const scale = length(a) * length(b);
  if (a.length !== b.length || !(scale > 0) || !Number.isFinite(scale)) return null;
  return Math.max(-1, Math.min(1, a.reduce((sum, x, i) => sum + x * b[i]!, 0) / scale));
}

const badReference = (message: string) => new VoiceSeparateError("bad_reference", message, 400);

function checkedReferences({ one, many }: VoiceReferences, dim: number): number[][] {
  if (one !== undefined && many !== undefined) throw badReference("Send reference_embedding or reference_embeddings, not both.");
  if (many !== undefined && (many.length < 1 || many.length > MAX_REFERENCES)) throw badReference(`reference_embeddings takes 1 to ${MAX_REFERENCES} vectors.`);
  const vectors = many ?? (one === undefined ? [] : [one]);
  for (const vector of vectors) {
    if (vector.length !== dim || !vector.every((x) => typeof x === "number" && Number.isFinite(x)) || !(length(vector as number[]) > 0)) {
      throw badReference(`Each reference vector must be ${dim} finite numbers, not all zero, as /v1/audio/speaker-embedding returns.`);
    }
  }
  return vectors as number[][];
}

const dot = (a: Float32Array, b: Float32Array) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i]! * (b[i] ?? 0); return sum; };

/** How much of the input each stream holds: fit `input = a*first + b*second` by least squares and compare the two parts' energy.
 * The worker levels both streams, so their own loudness says nothing. Streams that cannot be told apart, or a silent input, split evenly. */
export function streamShares(input: Float32Array, first: Float32Array, second: Float32Array): [number, number] {
  const aa = dot(first, first), bb = dot(second, second), ab = dot(first, second), ax = dot(first, input), bx = dot(second, input);
  const det = aa * bb - ab * ab;
  let one: number, two: number;
  if (det > aa * bb * 1e-9) {
    const a = (ax * bb - bx * ab) / det, b = (bx * aa - ax * ab) / det;
    one = a * a * aa;
    two = b * b * bb;
  } else if (aa > 0 && bb > 0) {
    return [0.5, 0.5];
  } else {
    one = aa > 0 ? ax * ax / aa : 0;
    two = bb > 0 ? bx * bx / bb : 0;
  }
  const total = one + two;
  return total > 0 ? [one / total, two / total] : [0.5, 0.5];
}

export class VoiceSeparateService {
  private worker: VoiceSeparateWorker | null = null;
  private holder: { release(): void } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private busy = 0;
  /** Counts calls to stop(): work started before one must not bring a worker back. */
  private stops = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private deps: VoiceSeparateDeps = defaultDeps) {}

  /** One clip at a time; input is checked before anything starts. */
  async separate(audioBase64: string, reference?: unknown[] | VoiceReferences, signal?: AbortSignal): Promise<VoiceSeparation> {
    const samples = samplesOf(audioBase64);
    const speakers = checkedReferences(Array.isArray(reference) ? { one: reference } : reference ?? {}, this.deps.embeddingDim);
    this.busy++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const stops = this.stops;
    const run = () => this.execute(samples, speakers, stops, signal);
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    try {
      return await next;
    } finally {
      this.busy--;
      if (this.worker && this.busy === 0) {
        touch(VOICE_SEPARATE_WORKER_ID);
        this.timer = setTimeout(() => { this.deps.log("voice separate worker stopped after being idle"); this.discard(); }, idleMs());
      }
    }
  }

  stopIfIdle(): boolean {
    if (!this.worker || this.busy > 0) return false;
    this.discard();
    return true;
  }

  /** For removal and shutdown: drops the worker and cancels calls still waiting for one. */
  stop(): void {
    this.stops++;
    this.discard();
  }

  private discard(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const worker = this.worker;
    this.worker = null;
    worker?.kill();
    this.holder?.release();
    this.holder = null;
  }

  private checkNotStopped(stops: number): void {
    if (stops !== this.stops) throw new VoiceSeparateError("failed", "Voice separation was stopped. Try again.", 500);
  }

  private async execute(samples: Float32Array, speakers: number[][], stops: number, signal?: AbortSignal): Promise<VoiceSeparation> {
    if (signal?.aborted) throw new VoiceSeparateError("failed", "Cancelled.", 499);
    this.checkNotStopped(stops);
    const worker = this.worker ?? await this.start(stops, signal);
    let reply: VoiceSeparateReply;
    try { reply = await worker.request(samples); } catch { reply = { ok: false }; }
    const [first, second, extra] = reply.streams ?? [];
    if (!reply.ok || !first || !second || extra) {
      this.discard();
      throw new VoiceSeparateError("failed", "The two voices could not be separated. Try again.", 500);
    }
    const shares = streamShares(samples, first, second);
    const streams: [SeparatedStream, SeparatedStream] = [
      { ...await this.scored(first, speakers, signal), share: shares[0] },
      { ...await this.scored(second, speakers, signal), share: shares[1] },
    ];
    return { model_id: VOICE_SEPARATE_MODEL_ID, sample_rate: TARGET_SAMPLE_RATE, streams, ms: reply.ms ?? 0 };
  }

  private async scored(samples: Float32Array, speakers: number[][], signal?: AbortSignal): Promise<Omit<SeparatedStream, "share">> {
    const audio_base64 = wavBase64(samples);
    const enough = samples.length >= VOICE_SEPARATE_MIN_SECONDS * TARGET_SAMPLE_RATE && rms(samples) >= SILENCE_RMS;
    if (!speakers.length || !enough) return { audio_base64, score: null };
    // A stream that cannot be embedded has no score; the separated audio is still the answer.
    const vector = await this.deps.embed(audio_base64, signal).catch(() => null);
    const scores = vector ? speakers.map((speaker) => cosine(speaker, vector)).filter((score) => score !== null) : [];
    return { audio_base64, score: scores.length ? Math.max(...scores) : null };
  }

  private async start(stops: number, signal?: AbortSignal): Promise<VoiceSeparateWorker> {
    if (!this.deps.installed()) throw new VoiceSeparateError("not_installed", "Voice separation is not installed on this computer yet.", 503);
    try { await this.deps.ensureEnvironment(); } catch (error) { throw new VoiceSeparateError("setup_failed", `Voice separation could not be set up: ${error instanceof Error ? error.message : String(error)}.`, 503); }
    this.checkNotStopped(stops);
    const held = await this.deps.hold(signal);
    if (typeof held === "string") throw new VoiceSeparateError("no_memory", `There is not enough free memory for voice separation right now (${held}).`, 503);
    try {
      this.checkNotStopped(stops);
      const worker = await this.deps.spawn();
      if (stops !== this.stops) { worker.kill(); this.checkNotStopped(stops); }
      this.worker = worker;
      this.holder = held;
      void worker.exited.then(() => { if (this.worker === worker) this.discard(); });
      return worker;
    } catch (error) {
      held.release();
      if (error instanceof VoiceSeparateError) throw error;
      throw new VoiceSeparateError("failed", `Voice separation could not start: ${error instanceof Error ? error.message : String(error)}.`, 500);
    }
  }
}

/** Not pinned: the governor may unload the idle worker to make room. */
async function holdMemory(signal?: AbortSignal): Promise<{ release(): void } | string> {
  const answer = await admit({ id: VOICE_SEPARATE_WORKER_ID, kind: "jit", requestedBytes: ESTIMATED_BYTES, pinned: false });
  if ("refused" in answer) return answer.reason;
  let handle: GovernorHandle;
  if ("queued" in answer) {
    const cancelled = new Promise<{ refused: true; reason: string }>((resolve) => signal?.addEventListener("abort", () => resolve({ refused: true, reason: "Cancelled." }), { once: true }));
    const settled = await Promise.race([answer.admitted, cancelled]);
    if ("refused" in settled) {
      // An admission that arrives after the caller left must not stay held.
      void answer.admitted.then((late) => { if (!("refused" in late)) release(late); });
      return settled.reason;
    }
    handle = settled;
  } else handle = answer;
  return { release: () => release(handle) };
}

/** The speaker vector through the route that already serves it. */
async function embed(wav: string, signal?: AbortSignal): Promise<number[] | null> {
  const role = ROLE_IDS.find((id) => (ROLES[id].endpoints as readonly string[]).includes(SPEAKER_EMBEDDING_PATH))!;
  const result = await requestRole(role, SPEAKER_EMBEDDING_PATH, { audio_base64: wav }, signal);
  const vector = (result.body as { embedding?: unknown }).embedding;
  return result.status === 200 && Array.isArray(vector) && vector.every((x) => typeof x === "number") ? vector : null;
}

const defaultDeps: VoiceSeparateDeps = {
  installed: () => voiceSeparateSupported() && voiceSeparateEnvironmentReady() && voiceSeparateCheckpoint() !== null,
  ensureEnvironment: () => ensureVoiceSeparateEnvironment(),
  hold: holdMemory,
  spawn: spawnVoiceSeparateWorker,
  embed,
  embeddingDim: SPEAKER_EMBEDDING_DIM,
  log,
};

export const voiceSeparateService = new VoiceSeparateService();
setWarmWorkerUnload(VOICE_SEPARATE_WORKER_ID, () => voiceSeparateService.stopIfIdle());
