import { writeFileSync } from "@/lib/fs";
import { getModel } from "@/lib/modelStore";
import { STACK_FACE_ATTRIBUTES_MODELS } from "@/lib/modelCatalog";
import { join } from "node:path";
import { admit, release, type GovernorHandle } from "@/lib/governor";
import { PausableProcess, type PausableWorker } from "@/lib/heavyGate";
import { ensureUvEnvironment, managedEnv, uvVenvPython } from "@/lib/uvEnvironment";
import { dataDir } from "@/lib/paths";
import workerScript from "./face_attributes_worker.py" with { type: "file" };
import requirementsFile from "./face-attributes.darwin-arm64.requirements.txt" with { type: "file" };

export const FACE_ATTRIBUTES_MIN_WIDTH = 32;
export const FACE_ATTRIBUTES_RACE_THRESHOLD = 0.7156321406364441;
export const FACE_ATTRIBUTES_ESTIMATED_BYTES = 1_500_000_000;
export class FaceAttributesError extends Error { constructor(readonly code: string, message: string, readonly status: number) { super(message); } }
export type Guess = { age: number; gender: { label: "man" | "woman"; confidence: number }; race: { label: string; confidence: number }; quality?: string };
export type FaceAttributesWorker = { infer(image: Uint8Array, boxes: number[][]): Promise<Guess[]>; kill(): void; pausable?: PausableWorker };
const MODEL_MISSING = "Face attributes is not installed. Install it from Components, then try again.";

export class FaceAttributesService {
  constructor(private deps: { worker: () => FaceAttributesWorker; installed: () => boolean; quality?: (image: Uint8Array, box: number[]) => "ok" | "small" | "blurred" }) {}
  async attributes(image: Uint8Array, boxes: number[][]) {
    if (boxes.length > 8) throw new FaceAttributesError("too_many_faces", "Send at most 8 face boxes. Remove some boxes and try again.", 422);
    if (!this.deps.installed()) throw new FaceAttributesError("model_missing", MODEL_MISSING, 503);
    const worker = this.deps.worker();
    const guesses = await worker.infer(image, boxes);
    const quality = this.deps.quality ?? (() => "ok");
    return { faces: boxes.map((box, i) => { const px = Math.max(1, Math.floor(Math.min(box[2]!, box[3]!))); const q = px < FACE_ATTRIBUTES_MIN_WIDTH ? "small" : (guesses[i] as Guess & {quality?:string}|undefined)?.quality === "blurred" ? "blurred" : quality(image, box); const guess = guesses[i]; const unusable = q !== "ok"; const race = !unusable && guess && guess.race.confidence >= FACE_ATTRIBUTES_RACE_THRESHOLD ? { ...guess.race, label: ({ White:"white", Black:"black", "East Asian":"east_asian", "Southeast Asian":"southeast_asian", Indian:"indian", "Middle Eastern":"middle_eastern", Latino_Hispanic:"latino" } as Record<string,string>)[guess.race.label] } : null; return { box, face_px: px, quality: q, age: unusable || !guess ? null : { years: guess.age, low: Math.max(0, guess.age - (guess.age < 20 ? 6 : 8)), high: guess.age + (guess.age < 20 ? 6 : 8) }, gender: unusable || !guess ? null : guess.gender, race, expression: null }; }), model_ids: ["mivolo-v2", "fairface-resnet34"] };
  }
}

function modelPaths() { const face = getModel("mivolo-v2"), race = getModel("fairface-resnet34"), source = getModel("mivolo-src"); if (!face?.modelPath || !face.verifiedAt || !race?.modelPath || !race.verifiedAt || !source?.modelPath || !source.verifiedAt) return null; return { face: face.modelPath, race: race.modelPath, source: source.modelPath }; }
function envSpec() { const root = join(dataDir, "engines", "face-attributes", "v1"); return { name: "face-attributes", version: "v1", root, requirements: process.platform === "darwin" && process.arch === "arm64" ? requirementsFile : null, proof: join(root, "venv", "bin", "python") }; }
async function held(signal?: AbortSignal): Promise<{release():void}|string> { const a = await admit({ id: "face-attributes", kind: "jit", requestedBytes: FACE_ATTRIBUTES_ESTIMATED_BYTES, pinned: true }); if ("refused" in a) return a.reason; let h: GovernorHandle; if ("queued" in a) { const s = await Promise.race([a.admitted, new Promise<{refused:true;reason:string}>((resolve) => signal?.addEventListener("abort", () => resolve({refused:true,reason:"Cancelled."}), {once:true}))]); if ("refused" in s) return s.reason; h = s; } else h = a; return { release: () => release(h) }; }
const failedRun = () => new FaceAttributesError("failed", "Face attributes could not read this picture. Try again with a new picture.", 502);
/** One picture at a time over length-prefixed frames. A refusal or a dead worker rejects; it never reads as "no faces". */
export function framedWorker(child: { pid?: number; stdin: { write(data: Uint8Array): unknown; flush?(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }): FaceAttributesWorker {
  type Waiter = { resolve: (guesses: Guess[]) => void; reject: (error: unknown) => void };
  let waiting = null as Waiter | null;
  let queue: Promise<unknown> = Promise.resolve();
  let gone = false;
  let buffer = new Uint8Array();
  const fail = () => { waiting?.reject(failedRun()); waiting = null; };
  void (async () => { for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) void chunk; })();
  void (async () => {
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      const joined = new Uint8Array(buffer.length + chunk.length);
      joined.set(buffer); joined.set(chunk, buffer.length); buffer = joined;
      while (buffer.length >= 4) {
        const n = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0);
        if (buffer.length < n + 4) break;
        const row = JSON.parse(new TextDecoder().decode(buffer.slice(4, 4 + n))) as { ok?: boolean; guesses?: Guess[] };
        buffer = buffer.slice(n + 4);
        if (row.ok && row.guesses) { waiting?.resolve(row.guesses); waiting = null; } else fail();
      }
    }
  })();
  void child.exited.then(() => { gone = true; fail(); });
  const pausable = new PausableProcess(child.pid ?? null, child.exited);
  const send = (image: Uint8Array, boxes: number[][]) => new Promise<Guess[]>((resolve, reject) => {
    if (gone) return reject(failedRun());
    waiting = { resolve, reject };
    const head = new TextEncoder().encode(JSON.stringify({ models: modelPaths(), boxes }));
    const frame = new Uint8Array(8 + head.length + image.length);
    const view = new DataView(frame.buffer);
    view.setUint32(0, head.length); view.setUint32(4, image.length); frame.set(head, 8); frame.set(image, 8 + head.length);
    child.stdin.write(frame); child.stdin.flush?.();
  });
  return {
    pausable,
    kill: () => pausable.killAfterResume(() => child.kill()),
    infer: (image, boxes) => { const next = queue.then(() => send(image, boxes)); queue = next.catch(() => {}); return next; },
  };
}
let live: FaceAttributesWorker|null=null; let releaseHold:(()=>void)|null=null;
async function runtimeWorker(signal?:AbortSignal):Promise<FaceAttributesWorker> { if(live)return live; await ensureUvEnvironment(envSpec(),()=>{}); const memory=await held(signal); if(typeof memory==="string") throw new FaceAttributesError("no_memory",`There is not enough free memory for face attributes right now (${memory}).`,503); try { const paths=modelPaths(); if(!paths) throw new FaceAttributesError("model_missing",MODEL_MISSING,503); const root=envSpec().root; writeFileSync(join(root,"face_attributes_worker.py"),await Bun.file(workerScript).text()); const env=managedEnv({PYTHONUNBUFFERED:"1",HF_HUB_OFFLINE:"1",PYTHONDONTWRITEBYTECODE:"1"}); delete env.HF_TOKEN;delete env.HUGGING_FACE_HUB_TOKEN; const child=Bun.spawn([uvVenvPython(root),"-I",join(root,"face_attributes_worker.py")],{stdin:"pipe",stdout:"pipe",stderr:"pipe",env}); live=framedWorker(child); releaseHold=memory.release; void child.exited.then(()=>{if(live){live=null;if(releaseHold){releaseHold();releaseHold=null;}}}); return live; } catch(e) {memory.release();throw e;} }
export const faceAttributesService = { attributes: async (image: Uint8Array, boxes: number[][], signal?: AbortSignal) => {
  if (boxes.length > 8) throw new FaceAttributesError("too_many_faces", "Send at most 8 face boxes. Remove some boxes and try again.", 422);
  if (!modelPaths()) throw new FaceAttributesError("model_missing", MODEL_MISSING, 503);
  const worker = await runtimeWorker(signal);
  return new FaceAttributesService({ installed:()=>true, worker:()=>worker }).attributes(image, boxes);
} };
