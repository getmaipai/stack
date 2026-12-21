import { writeFileSync } from "@/lib/fs";
import { getModel } from "@/lib/modelStore";
import { STACK_HAND_LANDMARKS_MODELS } from "@/lib/modelCatalog";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { admit, release, type GovernorHandle } from "@/lib/governor";
import { PausableProcess, type PausableWorker } from "@/lib/heavyGate";
import { log } from "@/lib/log";
import { ensureUvEnvironment, managedEnv, uvVenvPython } from "@/lib/uvEnvironment";
import workerScript from "./hand_landmarks_worker.py" with { type: "file" };
import requirementsFile from "./hand-landmarks.darwin-arm64.requirements.txt" with { type: "file" };

export const HAND_LANDMARKS_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const HAND_LANDMARKS_RATE_PER_MINUTE = 12;
export const HAND_LANDMARKS_ESTIMATED_BYTES = 600_000_000;
export class HandLandmarksError extends Error { constructor(readonly code: string, message: string, readonly status: number) { super(message); } }
export type Hand = { points: [number, number][]; score: number };
export type HandReply = { ok: boolean; hands?: Hand[]; ms?: number; code?: string };
type Child = { pid?: number; stdin: { write(data: Uint8Array): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void };

export function framedWorker(child: Child) {
  const waiters: Array<{ resolve: (reply: HandReply) => void; reject: (error: unknown) => void }> = [];
  let queue: Promise<unknown> = Promise.resolve(); let buffer = new Uint8Array(); let gone = false;
  const fail = () => { waiters.shift()?.reject(new HandLandmarksError("failed", "Hand landmarks could not read this picture. Try again.", 502)); };
  void (async () => { for await (const _ of child.stderr as unknown as AsyncIterable<Uint8Array>) {} })().catch(() => {});
  void (async () => { for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) { const joined = new Uint8Array(buffer.length + chunk.length); joined.set(buffer); joined.set(chunk, buffer.length); buffer = joined; while (buffer.length >= 4) { const n = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0); if (buffer.length < n + 4) break; const row = JSON.parse(new TextDecoder().decode(buffer.slice(4, 4 + n))) as HandReply; buffer = buffer.slice(n + 4); if (row.ok && row.hands) { waiters.shift()?.resolve(row); } else fail(); } } })().catch(fail);
  void child.exited.then(() => { gone = true; fail(); });
  const pausable = new PausableProcess(child.pid ?? null, child.exited);
  return { pausable, kill: () => pausable.killAfterResume(() => child.kill()), infer(image: Uint8Array, model: string): Promise<HandReply> { const next = queue.then(() => new Promise<HandReply>((resolve, reject) => { if (gone) return reject(new HandLandmarksError("failed", "Hand landmarks worker exited.", 502)); waiters.push({ resolve, reject }); const header = new TextEncoder().encode(JSON.stringify({ model })); const frame = new Uint8Array(8 + header.length + image.length); const view = new DataView(frame.buffer); view.setUint32(0, header.length); view.setUint32(4, image.length); frame.set(header, 8); frame.set(image, 8 + header.length); child.stdin.write(frame); child.stdin.flush?.(); })); queue = next.catch(() => {}); return next; } };
}

const paths = () => { const model = getModel("hand-landmarker"); return model?.modelPath && model.verifiedAt ? model.modelPath : null; };
const root = join(dataDir, "engines", "hand-landmarks", "v1");
const hold = async (signal?: AbortSignal): Promise<{ release(): void } | string> => { const a = await admit({ id: "hand-landmarks", kind: "jit", requestedBytes: HAND_LANDMARKS_ESTIMATED_BYTES, pinned: true }); if ("refused" in a) return a.reason; let handle: GovernorHandle; if ("queued" in a) { const s = await Promise.race([a.admitted, new Promise<{ refused: true; reason: string }>((resolve) => signal?.addEventListener("abort", () => resolve({ refused: true, reason: "Cancelled." }), { once: true }))]); if ("refused" in s) return s.reason; handle = s; } else handle = a; return { release: () => release(handle) }; };

export class HandLandmarksService {
  private worker: ReturnType<typeof framedWorker> | null = null; private holder: { release(): void } | null = null; private busy = false; private times = new Map<string, number[]>();
  constructor(private deps: { installed: () => boolean; infer: (image: Uint8Array) => Promise<HandReply | { hands: Hand[]; ms: number }>; log: (message: string, ...args: unknown[]) => void; now?: () => number }) {}
  async landmarks(source: string, image: Uint8Array, signal?: AbortSignal): Promise<{ hands: Hand[] }> {
    if (image.length > HAND_LANDMARKS_MAX_IMAGE_BYTES) throw new HandLandmarksError("too_large", "The picture must be 2 MB or smaller.", 413);
    if (image.length < 4 || image[0] !== 255 || image[1] !== 216 || image.at(-2) !== 255 || image.at(-1) !== 217) throw new HandLandmarksError("not_jpeg", "Send one complete JPEG picture.", 415);
    const now = (this.deps.now ?? Date.now)(); const recent = (this.times.get(source) ?? []).filter((t) => now - t < 60_000); if (recent.length >= HAND_LANDMARKS_RATE_PER_MINUTE) throw new HandLandmarksError("too_fast", "Hand landmarks accepts at most 12 pictures a minute. Wait and try again.", 429); recent.push(now); this.times.set(source, recent);
    if (!this.deps.installed()) throw new HandLandmarksError("model_missing", "Hand landmarks is not installed. Install it from Components, then try again.", 503);
    if (signal?.aborted) throw new HandLandmarksError("failed", "Cancelled.", 499);
    if (this.busy) throw new HandLandmarksError("too_fast", "Hand landmarks is already processing a picture. Try again shortly.", 429); this.busy = true;
    try { const raw = await this.deps.infer(image); const reply: HandReply = "ok" in raw ? raw : { ok: true, ...raw }; if (!reply.ok || !reply.hands) throw new HandLandmarksError("failed", "Hand landmarks could not read this picture.", 502); const hands = reply.hands.slice(0, 2); this.deps.log("hand landmarks: %d hands in %d ms", hands.length, Math.round(reply.ms ?? 0)); return { hands }; } finally { this.busy = false; }
  }
}

async function runtimeInfer(image: Uint8Array, signal?: AbortSignal): Promise<HandReply> {
  const model = paths(); if (!model) throw new HandLandmarksError("model_missing", "Hand landmarks is not installed. Install it from Components, then try again.", 503);
  if (!worker) { const spec = { name: "hand-landmarks", version: "v1", root, requirements: process.platform === "darwin" && process.arch === "arm64" ? requirementsFile : null, proof: join(root, "venv", "bin", "python") }; await ensureUvEnvironment(spec, () => {}); const memory = await hold(signal); if (typeof memory === "string") throw new HandLandmarksError("no_memory", `There is not enough free memory for hand landmarks right now (${memory}).`, 503); try { writeFileSync(join(root, "hand_landmarks_worker.py"), await Bun.file(workerScript).text()); const env = managedEnv({ PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" }); const child = Bun.spawn([uvVenvPython(root), "-I", join(root, "hand_landmarks_worker.py")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env }); worker = framedWorker(child); holder = memory; void child.exited.then(() => { if (worker) { worker = null; holder?.release(); holder = null; } }); } catch (e) { memory.release(); throw e; } }
  return worker.infer(image, model);
}
let worker: ReturnType<typeof framedWorker> | null = null; let holder: { release(): void } | null = null;
export const handLandmarksService = new HandLandmarksService({ installed: () => STACK_HAND_LANDMARKS_MODELS.every((pin) => !!getModel(pin.id)), infer: (image) => runtimeInfer(image), log });
