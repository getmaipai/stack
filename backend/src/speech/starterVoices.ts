// VOICES-02b: the starter voices as one Stack voice pack, `starter-voices` (catalog package `voices/starter-voices`).
// Eleven slots: the engine's own Standard voice (a designed Standard candidate is on the listening page; it replaces the engine default only if kept)
// and ten VoxCPM2 DESIGNED voices (the voice engine decided by blind listening on 2026-11-19; Chatterbox is not used).
// Voice Design needs no reference audio: a plain description in parentheses at the start of the text (gender, age, accent, tone, pace)
// makes a new voice. A designed voice is different on every render, so each slot is designed ONCE and that clip is saved and pinned
// by sha256; from then on the live path clones the saved clip (design-then-clone), which keeps the same person across requests.
// Each description names a neutral American or British accent and the same casual register. They replace the earlier VCTK clones
// (studio clips of real readers) after Jesse asked why VoxCPM2's own voices were not used; no recorded voice sits behind them.
// Accents were measured with an accent classifier on the designed clip and on the clone (Home docs/design/household-voices-2026-10-20.md).
// Plain labels, never a person's name. A slot is listed only when its listening gate passed, its clip is pinned by sha256 and its measured quality reaches the gate; a metric
// never passes a slot alone (docs/design/voices-2026-10-18.md section 1.3 in Home).
// Quality gate (measured 2026-12-06): a designed clip is a random draw, and its speech quality ranges from clean to hissy (DNSMOS P.835
// overall 1.8 to 3.4, background 2.4 to 4.0 across seeds of one description). Cloning copies that hiss and, in 7 of 11 slots, adds to it,
// while the same cloning path on a clean recording stays clean. So each slot is designed several times, the best clip is pinned, and a
// pinned clip lists only when its measured quality (`clip.quality`) reaches STARTER_CLIP_QUALITY_GATE. Steps, guidance, weights
// precision (bf16, 4-bit), the 24 kHz output and the MP3 of the listening page did not move the scores beyond run-to-run noise.
// Best of several designs (2026-12-06): every designed slot ships its pinned clip as data, `starter-voices/<slot id>.flac` (24 kHz mono,
// lossless), with the numbers that picked it in `starter-voices/clips.json`: each slot was designed from many seeds, every clip and its
// clone was scored for speech quality (DNSMOS) and accent (dima806/english_accents_classification), and the best one that passes every gate
// with its clone included is the one shipped. A clip lists only when all of those measurements reach the gates below.
// TODO(listening gate, needs a person to listen): every slot below is `pending`. Passing a slot means: listen to its pinned clip next
// to its clone, then a parent or Jesse sets `gate: "passed"`. The clips are already pinned; the measurements never pass a slot alone.
import { join } from "node:path";
import type { Voice } from "@/wire/voice";
import shippedClips from "@/speech/starter-voices/clips.json";
import { TTS_ENGINES, isVoxcpm2Engine, type TtsEngineId } from "@/speech/ttsEngines";

export const STARTER_VOICES_PACK = "starter-voices";

export type StarterOrigin = "engine-default" | "designed";
/** Speech-quality scores of a pinned clip (DNSMOS P.835, 1 to 5, higher is cleaner): overall, and background noise on its own. */
export interface StarterClipQuality { overall: number; background: number }
/** The lowest scores a pinned starter clip may have: just under what clean recordings and the clean designed clips measured (about 3.3 and 4.0). */
export const STARTER_CLIP_QUALITY_GATE: StarterClipQuality = { overall: 3.1, background: 3.7 };
/** The accent classifier's probability, for the slot's own accent (American = us + canada, British = england), that both the clip and its clone must reach. */
export const STARTER_ACCENT_GATE = 0.7;
export type StarterAccentTarget = "american" | "british";
export interface StarterClipAccent { target: StarterAccentTarget; clip: number; clone: number }
export function clipQualityPasses(quality: StarterClipQuality | undefined): boolean {
  return quality !== undefined && Number.isFinite(quality.overall) && Number.isFinite(quality.background)
    && quality.overall >= STARTER_CLIP_QUALITY_GATE.overall && quality.background >= STARTER_CLIP_QUALITY_GATE.background;
}
/** A pinned clip with its measurements: the clip's and its clone's speech quality, and the accent of both (all must reach the gates to list). */
export interface StarterClip {
  sha256: string; bytes: number;
  quality?: StarterClipQuality;
  clone?: StarterClipQuality;
  accent?: StarterClipAccent;
  /** The render seed of the winning design, kept so the pick can be traced (the clip, not the seed, is the voice). */
  seed?: number;
}
/** All three measurements reach their gates, and the accent measured is the one the slot promises. */
export function clipMeasurementsPass(clip: StarterClip | null, target: StarterAccentTarget): boolean {
  return clip !== null && clipQualityPasses(clip.quality) && clipQualityPasses(clip.clone)
    && clip.accent !== undefined && clip.accent.target === target
    && Number.isFinite(clip.accent.clip) && Number.isFinite(clip.accent.clone)
    && clip.accent.clip >= STARTER_ACCENT_GATE && clip.accent.clone >= STARTER_ACCENT_GATE;
}
/** How a voice is made: the plain description VoxCPM2 designs it from, once. The saved clip, not the description, is the voice afterwards. */
export interface StarterDesign { description: string }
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
  /** The description the voice was designed from; absent for the engine-default slot. */
  design: StarterDesign | null;
  /** The pinned designed clip (the clone source for every later request); absent until the listening gate picks one. The engine-default slot has none. */
  clip: StarterClip | null;
  /** The tags this voice measured as rendering; each voice keeps its own list (VoxCPM2 renders none). */
  tags: string[];
}

const slot = (id: string, label: string, detail: string, origin: StarterOrigin, gender: Voice["gender"], country: string, design: StarterDesign | null): StarterSlot =>
  ({ id: `starter-${id}`, label, detail, origin, gender, language: "en", country, audience: "everyone", gate: "pending", design, clip: (shippedClips as Record<string, StarterClip>)[`starter-${id}`] ?? null, tags: [] });
export const STARTER_VOICE_SLOTS: StarterSlot[] = [
  slot("standard", "Standard", "The engine's own voice", "engine-default", "unknown", "unknown", null),
  slot("warm-calm", "Warm and calm", "British accent, lower female voice", "designed", "female", "GB", { description: "a woman in her forties, British English with a neutral accent, warm and calm, slightly low pitch, unhurried pace, talking casually like she is chatting with a friend, not reading aloud" }),
  slot("bright-quick", "Bright and quick", "American accent, higher female voice", "designed", "female", "US", { description: "a young woman in her twenties, American English with a neutral accent, bright and upbeat, higher pitch, fast pace, talking casually like she is chatting with a friend, not reading aloud" }),
  slot("steady-clear", "Steady and clear", "British accent, steady male voice", "designed", "male", "GB", { description: "a man in his forties, British English with a neutral accent, steady and clear, mid-range pitch, medium pace, talking casually like he is chatting with a friend, not reading aloud" }),
  slot("friendly-relaxed", "Friendly and relaxed", "American accent, relaxed male voice", "designed", "male", "US", { description: "a man in his thirties, American English with a neutral accent, friendly and relaxed, mid-range pitch, easy medium pace, talking casually like he is chatting with a friend, not reading aloud" }),
  slot("soft-slow", "Soft and slow", "American accent, soft lower female voice", "designed", "female", "US", { description: "a woman in her fifties, American English with a neutral accent, soft and gentle, slightly low pitch, slow pace, talking casually like she is chatting with a friend, not reading aloud" }),
  slot("lively-storyteller", "Lively storyteller", "British accent, expressive male voice", "designed", "male", "GB", { description: "a man in his thirties with a British accent from southern England, standard British English and not American, expressive and animated, mid-range pitch, lively pace, talking casually like he is chatting with a friend, not reading aloud" }),
  slot("crisp-neutral-uk", "Crisp and neutral", "British accent, even female voice", "designed", "female", "GB", { description: "an English woman in her forties from the south of England, neutral British accent, crisp and even, medium pace, talking casually like she is chatting with a friend, not reading aloud" }),
  slot("deep-measured-uk", "Deep and measured", "British accent, deep male voice", "designed", "male", "GB", { description: "a man in his fifties, British English with a neutral accent, deep and measured, low pitch, slow steady pace, talking casually like he is chatting with a friend, not reading aloud" }),
  slot("clear-even-us", "Clear and even", "American accent, even female voice", "designed", "female", "US", { description: "a woman in her forties, American English with a neutral accent, clear and even, slightly low pitch, steady medium pace, talking casually like she is chatting with a friend, not reading aloud" }),
  slot("easygoing-us", "Easygoing", "American accent, easygoing male voice", "designed", "male", "US", { description: "a man in his twenties, American English with a neutral accent, easygoing and laid-back, mid-range pitch, slightly slow casual pace, talking casually like he is chatting with a friend, not reading aloud" }),
];

const listable = (s: StarterSlot): boolean =>
  s.origin !== "engine-default" && s.gate === "passed" && s.clip !== null && clipMeasurementsPass(s.clip, s.country === "GB" ? "british" : "american");

/** Where a slot's pinned clip file lives (the clone source for every request): `starter-voices/<slot id>.flac` beside this file. */
export const starterClipFile = (id: string): string => join(import.meta.dir, "starter-voices", `${id}.flac`);

/** Starter voices are designed and cloned by VoxCPM2 (decided by blind listening, 2026-11-19), so only its two sizes list them; Chatterbox and Pocket do not. */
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
    licence: null, revision: s.clip!.sha256.slice(0, 12),
    engine: definition.catalogEngine, tts: { engine: definition.catalogEngine, tags: [...s.tags] },
  }));
}
