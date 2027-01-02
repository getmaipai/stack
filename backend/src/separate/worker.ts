// The real separation worker: its uv environment, its scrubbed process
// environment and the framing to separate_worker.py.
import { existsSync, mkdirSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { PausableProcess } from "@/lib/heavyGate";
import { log } from "@/lib/log";
import { STACK_VOICE_SEPARATE_MODEL_ID } from "@/lib/modelCatalog";
import { getModel } from "@/lib/modelStore";
import { registerOwned } from "@/lib/ownedProcesses";
import { TreeSnapshot } from "@/lib/processTree";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, managedEnv, uvEnvironmentReady, uvVenvPath, uvVenvPython, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import type { VoiceSeparateReply, VoiceSeparateWorker } from "@/separate/separate";
import workerScript from "./separate_worker.py" with { type: "file" };
import requirements from "./voice-separate.darwin-arm64.requirements.txt" with { type: "file" };

export const VOICE_SEPARATE_NAME = "voice-separate";
/** The clearvoice release the network comes from. */
export const VOICE_SEPARATE_VERSION = "0.1.2";
export const VOICE_SEPARATE_MODEL_ID = STACK_VOICE_SEPARATE_MODEL_ID;
export const VOICE_SEPARATE_CHECKPOINT = "last_best_checkpoint.pt";
/** A hung worker is killed after this long. */
const REQUEST_TIMEOUT_MS = 120_000;

export const voiceSeparateRoot = (): string => engineTagRoot(VOICE_SEPARATE_NAME, VOICE_SEPARATE_VERSION);
export const voiceSeparateSupported = (): boolean => process.platform === "darwin" && process.arch === "arm64";

export function voiceSeparateSpec(): UvEnvironmentSpec {
  const root = voiceSeparateRoot();
  return {
    name: VOICE_SEPARATE_NAME, version: VOICE_SEPARATE_VERSION, root,
    requirements: voiceSeparateSupported() ? requirements : null,
    noDeps: true,
    proof: join(uvVenvPath(root), "lib", "python3.12", "site-packages", "clearvoice", "__init__.py"),
  };
}

export const voiceSeparateEnvironmentReady = (): boolean => uvEnvironmentReady(voiceSeparateSpec());

export function ensureVoiceSeparateEnvironment(onPhase: (phase: string) => void = () => {}, signal?: AbortSignal): Promise<void> {
  return ensureUvEnvironment(voiceSeparateSpec(), onPhase, { signal });
}

/** The verified checkpoint file, or null when the model is not installed. */
export function voiceSeparateCheckpoint(): string | null {
  const record = getModel(VOICE_SEPARATE_MODEL_ID);
  if (!record?.modelPath || !record.verifiedAt) return null;
  const file = join(record.modelPath, VOICE_SEPARATE_CHECKPOINT);
  return existsSync(file) ? file : null;
}

export function voiceSeparateWorkerEnv(): Record<string, string> {
  const env = managedEnv({ PYTHONUNBUFFERED: "1", HF_HUB_OFFLINE: "1" });
  for (const key of Object.keys(env)) if (/TOKEN|KEY|SECRET|PROXY/i.test(key)) delete env[key];
  return env;
}

interface Child {
  pid?: number;
  stdin: { write(data: Uint8Array): unknown; flush?(): unknown };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}

export function voiceSeparateWorkerHandle(child: Child, model: string): VoiceSeparateWorker {
  let waiting: { resolve(reply: VoiceSeparateReply): void } | null = null;
  const settle = (reply: VoiceSeparateReply) => { const current = waiting; waiting = null; current?.resolve(reply); };
  let expected = 0;
  let device = "";
  void (async () => { for await (const _ of child.stderr as unknown as AsyncIterable<Uint8Array>) {} })().catch(() => {});
  void (async () => {
    let chunks: Uint8Array[] = [];
    let have = 0;
    let need = 8;
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      have += chunk.length;
      while (have >= need) {
        const buffer = Buffer.concat(chunks);
        chunks = [buffer];
        const head = buffer.readUInt32BE(0);
        const total = 8 + head + buffer.readUInt32BE(4);
        if (buffer.length < total) { need = total; break; }
        const reply = JSON.parse(buffer.subarray(8, 8 + head).toString("utf8")) as { ok: boolean; ms?: number; device?: string };
        // A copy, so each view is aligned and owns its bytes.
        const audio = new Float32Array(new Uint8Array(buffer.subarray(8 + head, total)).buffer);
        chunks = [buffer.subarray(total)];
        have = buffer.length - total;
        need = 8;
        const samples = expected;
        if (reply.device && reply.device !== device) { device = reply.device; log(`voice separate worker runs on ${device}`); }
        settle(reply.ok && audio.length === samples * 2 ? { ok: true, ms: reply.ms ?? 0, streams: [audio.slice(0, samples), audio.slice(samples)] } : { ok: false });
      }
    }
  })().catch(() => { settle({ ok: false }); child.kill(); });
  const tree = new TreeSnapshot(child.pid ?? -1);
  const owned = child.pid ? registerOwned("voice-separate-worker", tree) : null;
  const pausable = new PausableProcess(child.pid ?? null, child.exited);
  const exited = child.exited.then((code) => { owned?.finished(); settle({ ok: false }); return code; });
  return {
    exited,
    kill: () => pausable.killAfterResume(() => child.kill()),
    request: (samples) => new Promise((resolve) => {
      const timer = setTimeout(() => { settle({ ok: false }); child.kill(); }, REQUEST_TIMEOUT_MS);
      expected = samples.length;
      waiting = { resolve: (reply) => { clearTimeout(timer); resolve(reply); } };
      const header = new TextEncoder().encode(JSON.stringify({ model }));
      const audio = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
      const frame = new Uint8Array(8 + header.length + audio.length);
      const view = new DataView(frame.buffer);
      view.setUint32(0, header.length);
      view.setUint32(4, audio.length);
      frame.set(header, 8);
      frame.set(audio, 8 + header.length);
      tree.refresh();
      owned?.refresh();
      child.stdin.write(frame);
      child.stdin.flush?.();
    }),
  };
}

/** Isolated mode ignores PYTHON* variables, so "no bytecode" has to be the -B flag. */
export const voiceSeparateCommand = (python: string, script: string): string[] => [python, "-I", "-B", script];

/** The arguments are for a run against an interpreter and checkpoint outside the data folder (tests, measurement). */
export async function spawnVoiceSeparateWorker(python?: string, checkpoint?: string): Promise<VoiceSeparateWorker> {
  const model = checkpoint ?? voiceSeparateCheckpoint();
  if (!model) throw new Error("The voice separation model is not installed.");
  const root = voiceSeparateRoot();
  mkdirSync(root, { recursive: true });
  const script = join(root, "separate_worker.py");
  writeFileSync(script, await Bun.file(workerScript).text());
  const child = Bun.spawn(voiceSeparateCommand(python ?? uvVenvPython(root), script), { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: voiceSeparateWorkerEnv() });
  return voiceSeparateWorkerHandle(child, model);
}
