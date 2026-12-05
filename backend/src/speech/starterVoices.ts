// VOICES-02b: the starter voices as one Stack voice pack, `starter-voices` (catalog package `voices/starter-voices`).
// Eleven slots: the engine's own Standard voice, six from anonymous CC0 donations, four synthetic. A slot is listed
// only when its listening gate passed and its reference clip is pinned by sha256; a metric never passes a slot alone
// (docs/design/voices-2026-10-18.md section 1.3 in Home). Plain labels, never a person's name.
// TODO(listening gate, needs a person to listen): every slot below is `pending`. Passing a slot means: pick the clip,
// pin it here with its sha256 and size, measure median F0 (adult, under about 260 Hz for female-sounding), read the STT
// transcript for names, run the WER and six-tag round trip, then a parent or Jesse listens and sets `gate: "passed"`.
import type { Voice } from "@/wire/voice";
import { TTS_ENGINES } from "@/speech/ttsEngines";

export const STARTER_VOICES_PACK = "starter-voices";

export type StarterOrigin = "engine-default" | "donation" | "synthetic";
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
  /** The pinned reference clip; absent until the listening gate picks one. The engine-default slot has none. */
  clip: { sha256: string; bytes: number } | null;
  /** The tags this voice measured as rendering; each voice keeps its own list. */
  tags: string[];
}

const slot = (id: string, label: string, detail: string, origin: StarterOrigin, gender: Voice["gender"], country = "unknown"): StarterSlot =>
  ({ id: `starter-${id}`, label, detail, origin, gender, language: "en", country, audience: "everyone", gate: "pending", clip: null, tags: [] });

export const STARTER_VOICE_SLOTS: StarterSlot[] = [
  slot("standard", "Standard", "The engine's own voice", "engine-default", "unknown"),
  slot("warm-calm", "Warm and calm", "Lower, female-sounding", "donation", "female"),
  slot("bright-quick", "Bright and quick", "Higher, female-sounding, adult", "donation", "female"),
  slot("steady-clear", "Steady and clear", "Lower, male-sounding", "donation", "male"),
  slot("friendly-relaxed", "Friendly and relaxed", "Mid, male-sounding", "donation", "male"),
  slot("soft-slow", "Soft and slow", "Mid register, quiet", "donation", "neutral"),
  slot("lively-storyteller", "Lively storyteller", "Mid register, expressive", "donation", "neutral"),
  slot("crisp-neutral-uk", "Crisp and neutral", "British accent, female-sounding", "synthetic", "female", "GB"),
  slot("deep-measured-uk", "Deep and measured", "British accent, male-sounding", "synthetic", "male", "GB"),
  slot("clear-even-us", "Clear and even", "American accent, female-sounding", "synthetic", "female", "US"),
  slot("easygoing-us", "Easygoing", "American accent, male-sounding", "synthetic", "male", "US"),
];

const listable = (s: StarterSlot): boolean => s.origin !== "engine-default" && s.gate === "passed" && s.clip !== null;

/** How far the listening gate is: what a person still has to listen to. */
export function starterVoicesGate(slots: StarterSlot[] = STARTER_VOICE_SLOTS): { passed: number; pending: string[] } {
  return { passed: slots.filter((s) => s.gate === "passed").length, pending: slots.filter((s) => s.gate !== "passed").map((s) => s.id) };
}

/** The voice rows for slots that passed the gate. The Standard slot is the engine's own default row, never listed twice. */
export function listStarterVoices(slots: StarterSlot[] = STARTER_VOICE_SLOTS): Voice[] {
  const definition = TTS_ENGINES["chatterbox-turbo"];
  return slots.filter(listable).map((s) => ({
    id: s.id, name: s.label, description: s.detail, language: s.language, country: s.country, gender: s.gender,
    audience: s.audience, group: "standard" as const, source: "starter" as const, onDisk: true,
    licence: s.origin === "donation" ? "CC0-1.0" : "Apache-2.0", revision: s.clip!.sha256.slice(0, 12),
    engine: definition.catalogEngine, tts: { engine: definition.catalogEngine, tags: [...s.tags] },
  }));
}
