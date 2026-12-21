import { getModel } from "@/lib/modelStore";
import { STACK_FACE_ATTRIBUTES_MODELS } from "@/lib/modelCatalog";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
export const FACE_ATTRIBUTES_MIN_WIDTH = 32;
export const FACE_ATTRIBUTES_RACE_THRESHOLD = 0.7156321406364441;
export class FaceAttributesError extends Error { constructor(readonly code: string, message: string, readonly status: number) { super(message); } }
export type FaceAttributesWorker = { infer(image: Uint8Array, boxes: number[][]): Promise<Array<{ age: number; gender: { label: "man" | "woman"; confidence: number }; race: { label: string; confidence: number } }>>; kill(): void };
type Guess = { years: number; gender: {label:"man"|"woman";confidence:number}; race: {label:string;confidence:number} };
export class FaceAttributesService {
  constructor(private deps: { worker: () => FaceAttributesWorker; installed: () => boolean }) {}
  async attributes(image: Uint8Array, boxes: number[][]) {
    if (boxes.length > 8) throw new FaceAttributesError("too_many_faces", "Send at most 8 face boxes. Remove some boxes and try again.", 422);
    if (!this.deps.installed()) throw new FaceAttributesError("model_missing", "Face attributes is not installed. Install it from Components, then try again.", 503);
    const guesses = await this.deps.worker().infer(image, boxes);
    return { faces: boxes.map((box, i) => { const px = Math.max(1, Math.floor(Math.min(box[2]!, box[3]!))); const guess = guesses[i] as Guess | undefined; const small = px < FACE_ATTRIBUTES_MIN_WIDTH; const race = guess && guess.race.confidence >= FACE_ATTRIBUTES_RACE_THRESHOLD ? { ...guess.race, label: ({ White:"white", Black:"black", "East Asian":"east_asian", "Southeast Asian":"southeast_asian", Indian:"indian", "Middle Eastern":"middle_eastern", Latino_Hispanic:"latino" } as Record<string,string>)[guess.race.label] } : null; return { box, face_px: px, quality: small ? "small" : "ok", age: small || !guess ? null : { years: guess.years, low: Math.max(0, guess.years - (guess.years < 20 ? 6 : 8)), high: guess.years + (guess.years < 20 ? 6 : 8) }, gender: small || !guess ? null : guess.gender, race: small ? null : race, expression: null }; }), model_ids: ["mivolo-v2", "fairface-resnet34"] };
  }
}
const defaults = { installed: () => STACK_FACE_ATTRIBUTES_MODELS.every((pin) => !!getModel(pin.id)), worker: (): FaceAttributesWorker => ({ async infer() { throw new Error("Face attributes worker runtime is unavailable."); }, kill() {} }) };
export const faceAttributesService = new FaceAttributesService(defaults);
void join; void dataDir;
