// VOICES-02b: the starter voices as one Stack voice pack, `starter-voices` (catalog package `voices/starter-voices`).
// Eleven slots: the engine's own Standard voice and ten voices cloned by VoxCPM2 (the voice engine decided by blind listening on
// 2026-11-19; Chatterbox is not used for these) from clean studio reference clips of the VCTK corpus (CC-BY-4.0), five American and
// five British, five female-sounding and five male-sounding. The accents are VCTK's own labels for each speaker and were re-measured
// on the clip and on the clone with an accent classifier (Home docs/design/household-voices-2026-10-20.md). No anonymous donation clips and no synthetic clips:
// the first set (donated clips cloned by Chatterbox) sounded Indian in three of six clones. Plain labels, never a person's name; a
// reference carries only the corpus speaker code. A slot is listed only when its listening gate passed and its clip is pinned by
// sha256; a metric never passes a slot alone (docs/design/voices-2026-10-18.md section 1.3 in Home).
// TODO(listening gate, needs a person to listen): every slot below is `pending`. Passing a slot means: listen to the clone next to
// its plain reference, pin the clip here with its sha256 and size, then a parent or Jesse sets `gate: "passed"`.
import type { Voice } from "@/wire/voice";
import { TTS_ENGINES, isVoxcpm2Engine, type TtsEngineId } from "@/speech/ttsEngines";

export const STARTER_VOICES_PACK = "starter-voices";

export type StarterOrigin = "engine-default" | "reference";
/** Where a reference clip comes from: the corpus and its anonymous speaker code (never a person's name). */
export interface StarterReference { corpus: "vctk"; speaker: string; utterance: string }
export interface StarterSlot {
  id: string;
  label: string;
  /** Second line: accent and register. */
  detail: string;
  origin: StarterOrigin;
  gender: Voice["gender"];
  language: string;
  country: string;
  audience: "everyone" | "admin";
  gate: "pending" | "passed";
  /** The corpus clip the voice is cloned from; absent for the engine-default slot. */
  reference: StarterReference | null;
  /** The pinned reference clip; absent until the listening gate picks one. The engine-default slot has none. */
  clip: { sha256: string; bytes: number } | null;
  /** The tags this voice measured as rendering; each voice keeps its own list (VoxCPM2 renders none). */
  tags: string[];
}

const slot = (id: string, label: string, detail: string, origin: StarterOrigin, gender: Voice["gender"], country: string, reference: StarterReference | null): StarterSlot =>
  ({ id: `starter-${id}`, label, detail, origin, gender, language: "en", country, audience: "everyone", gate: "pending", reference, clip: null, tags: [] });
const vctk = (speaker: string): StarterReference => ({ corpus: "vctk", speaker, utterance: "023" });

export const STARTER_VOICE_SLOTS: StarterSlot[] = [
  slot("standard", "Standard", "The engine's own voice", "engine-default", "unknown", "unknown", null),
  slot("warm-calm", "Warm and calm", "British accent, lower female voice", "reference", "female", "GB", vctk("p225")),
  slot("bright-quick", "Bright and quick", "American accent, higher female voice", "reference", "female", "US", vctk("p305")),
  slot("steady-clear", "Steady and clear", "British accent, steady male voice", "reference", "male", "GB", vctk("p270")),
  slot("friendly-relaxed", "Friendly and relaxed", "American accent, relaxed male voice", "reference", "male", "US", vctk("p334")),
  slot("soft-slow", "Soft and slow", "American accent, soft lower female voice", "reference", "female", "US", vctk("p301")),
  slot("lively-storyteller", "Lively storyteller", "British accent, expressive male voice", "reference", "male", "GB", vctk("p273")),
  slot("crisp-neutral-uk", "Crisp and neutral", "British accent, even female voice", "reference", "female", "GB", vctk("p244")),
  slot("deep-measured-uk", "Deep and measured", "British accent, deep male voice", "reference", "male", "GB", vctk("p226")),
  slot("clear-even-us", "Clear and even", "American accent, even female voice", "reference", "female", "US", vctk("p306")),
  slot("easygoing-us", "Easygoing", "American accent, easygoing male voice", "reference", "male", "US", vctk("p311")),
];

const listable = (s: StarterSlot): boolean => s.origin !== "engine-default" && s.gate === "passed" && s.clip !== null;

/** Starter voices are cloned by VoxCPM2 (decided by blind listening, 2026-11-19), so only its two sizes list them; Chatterbox and Pocket do not. */
export function startersFor(engine: TtsEngineId): boolean { return isVoxcpm2Engine(engine); }

/** How far the listening gate is: what a person still has to listen to. */
export function starterVoicesGate(slots: StarterSlot[] = STARTER_VOICE_SLOTS): { passed: number; pending: string[] } {
  return { passed: slots.filter((s) => s.gate === "passed").length, pending: slots.filter((s) => s.gate !== "passed").map((s) => s.id) };
}

/** The voice rows for slots that passed the gate, rendered by the VoxCPM2 engine in effect. The Standard slot is the engine's own default row, never listed twice. */
export function listStarterVoices(slots: StarterSlot[] = STARTER_VOICE_SLOTS, engine: TtsEngineId = "voxcpm2"): Voice[] {
  if (!startersFor(engine)) return [];
  const definition = TTS_ENGINES[engine];
  return slots.filter(listable).map((s) => ({
    id: s.id, name: s.label, description: s.detail, language: s.language, country: s.country, gender: s.gender,
    audience: s.audience, group: "standard" as const, source: "starter" as const, onDisk: true,
    licence: "CC-BY-4.0", revision: s.clip!.sha256.slice(0, 12),
    engine: definition.catalogEngine, tts: { engine: definition.catalogEngine, tags: [...s.tags] },
  }));
}
