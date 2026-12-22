import { writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { admit, release, type GovernorHandle } from "@/lib/governor";
import { PausableProcess, type PausableWorker } from "@/lib/heavyGate";
import { log } from "@/lib/log";
import { ensureUvEnvironment, managedEnv, uvVenvPython } from "@/lib/uvEnvironment";
import { imageToolModelPath, imageToolsEnvironmentSpec, imageToolsRequirementsFileFor, imageToolsRoot } from "@/imagetools/imageTools";
import workerScript from "./objects_worker.py" with { type: "file" };

export const FIND_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const FIND_MODEL_ID = "image-tool-owlv2-base-patch16-ensemble";
export const FIND_TOKENIZER_ID = "image-tool-owlv2-tokenizer";
const ESTIMATED_BYTES = 3_000_000_000;
const idleMs = (): number => Number(process.env.FIND_IDLE_MS ?? 120_000);
export class FindObjectsError extends Error { constructor(readonly code: string, message: string, readonly status: number) { super(message); } }
export type FoundObject = { query: string; score: number; box: [number, number, number, number] };
export type FindReply = { ok: boolean; code?: string; objects?: FoundObject[]; width?: number; height?: number; ms?: number };
export interface FindObjectsWorker { request(model: string, tokenizer: string, jpeg: Uint8Array, queries: string[], minScore: number): Promise<FindReply>; kill(): void; exited: Promise<number>; pausable?: PausableWorker }
export interface FindObjectsDeps { supported(): boolean; ensureEnvironment(): Promise<void>; modelPath(): string | null; tokenizerPath(): string | null; hold(signal?: AbortSignal): Promise<{ release(): void } | string>; spawn(): Promise<FindObjectsWorker>; now(): number; log(message: string, ...values: unknown[]): void }
const completeJpeg = (b: Uint8Array) => b.length >= 4 && b[0] === 255 && b[1] === 216 && b[b.length - 2] === 255 && b[b.length - 1] === 217;
const validQueries = (q: string[]) => Array.isArray(q) && q.length >= 1 && q.length <= 8 && q.every((s) => typeof s === "string" && s.length >= 2 && s.length <= 40 && /^[A-Za-z -]+$/.test(s));
export function boxesToFractions(objects: FoundObject[], width: number, height: number): FoundObject[] { return objects.map((o) => ({ ...o, box: [o.box[0] / width, o.box[1] / height, o.box[2] / width, o.box[3] / height].map((v) => Math.max(0, Math.min(1, v))) as [number, number, number, number] })); }
export function nms(objects: FoundObject[], threshold = 0.5): FoundObject[] {
  const kept: FoundObject[] = [];
  for (const candidate of [...objects].sort((a, b) => b.score - a.score)) {
    const [x1, y1, x2, y2] = candidate.box;
    const overlaps = kept.some((prior) => {
      if (prior.query !== candidate.query) return false;
      const [a1, b1, a2, b2] = prior.box;
      const intersection = Math.max(0, Math.min(x2!, a2!) - Math.max(x1!, a1!)) * Math.max(0, Math.min(y2!, b2!) - Math.max(y1!, b1!));
      const area = Math.max(0, x2! - x1!) * Math.max(0, y2! - y1!) + Math.max(0, a2! - a1!) * Math.max(0, b2! - b1!) - intersection;
      return area > 0 && intersection / area > threshold;
    });
    if (!overlaps) kept.push(candidate);
  }
  return kept;
}
export class FindObjectsService {
  private worker: FindObjectsWorker | null = null; private holder: { release(): void } | null = null; private timer: ReturnType<typeof setTimeout> | null = null; private busy = 0; private building = false; private chain: Promise<unknown> = Promise.resolve(); private times = new Map<string, number[]>();
  constructor(private deps: FindObjectsDeps = defaultDeps) {}
  find(source: string, jpeg: Uint8Array, queries: string[], minScore = 0.15, signal?: AbortSignal): Promise<{ objects: FoundObject[]; model: string; cost: { ms: number } }> {
    if (jpeg.byteLength > FIND_MAX_IMAGE_BYTES) throw new FindObjectsError("too_large", "The picture must be 4 MB or smaller. Send a smaller JPEG.", 413);
    if (!completeJpeg(jpeg)) throw new FindObjectsError("not_jpeg", "Send one complete JPEG picture.", 415);
    if (!validQueries(queries) || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) return Promise.reject(new FindObjectsError("bad_queries", "Send 1 to 8 queries, each 2 to 40 letters, spaces or hyphens; min_score must be between 0 and 1.", 422));
    const now = this.deps.now(); const recent = (this.times.get(source) ?? []).filter((t) => now - t < 60_000); if (recent.length >= 60) throw new FindObjectsError("too_fast", "Find takes at most 60 pictures a minute from one source. Wait and try again.", 429); recent.push(now); this.times.set(source, recent);
    const run = () => this.execute(jpeg, queries, minScore, signal); const next = this.chain.then(run, run); this.chain = next.catch(() => {}); return next;
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; const w = this.worker; this.worker = null; w?.kill(); this.holder?.release(); this.holder = null; }
  private async execute(jpeg: Uint8Array, queries: string[], minScore: number, signal?: AbortSignal) {
    if (signal?.aborted) throw new FindObjectsError("failed", "Cancelled.", 499); this.busy++; if (this.timer) clearTimeout(this.timer); this.timer = null;
    try {
      const model = this.deps.modelPath(); const tokenizer = this.deps.tokenizerPath(); if (!model || !tokenizer) throw new FindObjectsError("model_missing", "The OWLv2 object finding model is not installed. Install the Look part, then try again.", 503);
      if (!this.worker) {
        if (!this.deps.supported()) throw new FindObjectsError("unsupported", "OWLv2 is not available on this computer yet.", 503);
        this.building = true; try { await this.deps.ensureEnvironment(); } catch (e) { throw new FindObjectsError("setup_failed", `OWLv2 could not be set up: ${e instanceof Error ? e.message : String(e)}.`, 503); } finally { this.building = false; }
        const held = await this.deps.hold(signal); if (typeof held === "string") throw new FindObjectsError("no_memory", `There is not enough free memory for OWLv2 right now (${held}).`, 503);
        try { this.worker = await this.deps.spawn(); this.holder = held; const worker = this.worker; void worker.exited.then(() => { if (this.worker === worker) this.stop(); }); } catch (e) { held.release(); throw new FindObjectsError("failed", `OWLv2 could not start: ${e instanceof Error ? e.message : String(e)}.`, 500); }
      }
      const reply = await this.worker.request(model, tokenizer, jpeg, queries, minScore); if (!reply.ok || !reply.objects) throw new FindObjectsError(reply.code ?? "failed", "OWLv2 could not read this picture. Try another one.", 500);
    const objects = nms(reply.objects).filter((o) => o.score >= minScore).slice(0, 20);
      return { objects: boxesToFractions(objects, reply.width ?? 1, reply.height ?? 1), model: FIND_MODEL_ID, cost: { ms: reply.ms ?? 0 } };
    } finally { this.busy--; if (this.worker && this.busy === 0) this.timer = setTimeout(() => { this.deps.log("find worker stopped after being idle"); this.stop(); }, idleMs()); }
  }
}
async function holdMemory(signal?: AbortSignal): Promise<{ release(): void } | string> { const answer = await admit({ id: "find-objects", kind: "jit", requestedBytes: ESTIMATED_BYTES, pinned: true }); if ("refused" in answer) return answer.reason; let handle: GovernorHandle; if ("queued" in answer) { const settled = await Promise.race([answer.admitted, new Promise<{ refused: true; reason: string }>((resolve) => signal?.addEventListener("abort", () => resolve({ refused: true, reason: "Cancelled." }), { once: true }))]); if ("refused" in settled) return settled.reason; handle = settled; } else handle = answer; return { release: () => release(handle) }; }
function workerHandle(child: { pid?: number; stdin: { write(d: Uint8Array): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }): FindObjectsWorker {
  const waiting: ((r: FindReply) => void)[] = []; void (async () => { for await (const _ of child.stderr as any) {} })().catch(() => {});
  void (async () => { let b = new Uint8Array(); for await (const c of child.stdout as any) { const joined = new Uint8Array(b.length + c.length); joined.set(b); joined.set(c, b.length); b = joined; while (b.length >= 4) { const n = new DataView(b.buffer, b.byteOffset, 4).getUint32(0); if (b.length < n + 4) break; const data = b.slice(4, n + 4); b = b.slice(n + 4); waiting.shift()?.(JSON.parse(new TextDecoder().decode(data))); } } })().catch(() => {});
  const exited = child.exited.then((c) => { waiting.splice(0).forEach((resolve) => resolve({ ok: false })); return c; }); const p = new PausableProcess(child.pid ?? null, child.exited);
  return { exited, pausable: p, kill: () => p.killAfterResume(() => child.kill()), request: (model, tokenizer, jpeg, queries, minScore) => new Promise((resolve) => { waiting.push(resolve); const h = new TextEncoder().encode(JSON.stringify({ model, tokenizer, queries, min_score: minScore })); const f = new Uint8Array(h.length + jpeg.length + 8); const v = new DataView(f.buffer); v.setUint32(0, h.length); v.setUint32(4, jpeg.length); f.set(h, 8); f.set(jpeg, h.length + 8); child.stdin.write(f); child.stdin.flush?.(); }) };
}
const root = imageToolsRoot();
const defaultDeps: FindObjectsDeps = { supported: () => imageToolsRequirementsFileFor() !== null, ensureEnvironment: () => ensureUvEnvironment(imageToolsEnvironmentSpec(), () => {}), modelPath: () => imageToolModelPath(FIND_MODEL_ID), tokenizerPath: () => imageToolModelPath(FIND_TOKENIZER_ID), hold: holdMemory, spawn: async () => { writeFileSync(join(root, "objects_worker.py"), await Bun.file(workerScript).text()); const env = managedEnv({ PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" }); return workerHandle(Bun.spawn([process.env.IMAGE_TOOLS_PYTHON ?? uvVenvPython(root), "-I", join(root, "objects_worker.py")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env })); }, now: () => Date.now(), log };
export const findObjectsService = new FindObjectsService();
