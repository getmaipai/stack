import type { AudioTag } from "@/speech/soundTagging";
import type { VocalEffort } from "@/speech/vocalEffort";

export const VOICE_TONE_CLASSES = [
  { tone: "laugh", labels: ["Laughter", "Giggle", "Chuckle, chortle", "Belly laugh"], threshold: 0.4 },
  { tone: "whisper", labels: ["Whispering"], threshold: 0.4 },
  { tone: "crying", labels: ["Crying, sobbing", "Whimper"], threshold: 0.4 },
  { tone: "sigh", labels: ["Sigh"], threshold: 0.4 },
  { tone: "raised_voice", labels: ["Shout", "Yell", "Screaming"], threshold: 0.4 },
] as const;
export type VoiceToneName = typeof VOICE_TONE_CLASSES[number]["tone"];
export interface VoiceTone { cues: Array<{ cue: VoiceToneName; score: number }>; effort: VocalEffort; }

export function mapTagsToVoiceTone(tags: AudioTag[], effort: VocalEffort): VoiceTone {
  const best = new Map<VoiceToneName, number>();
  for (const tag of tags) {
    const entry = VOICE_TONE_CLASSES.find((item) => (item.labels as readonly string[]).includes(tag.label));
    if (entry && tag.score >= entry.threshold) best.set(entry.tone, Math.max(tag.score, best.get(entry.tone) ?? 0));
  }
  if (effort === "whisper" && !best.has("whisper")) best.set("whisper", 0.6);
  return { cues: [...best].map(([cue, score]) => ({ cue, score })).sort((a, b) => b.score - a.score), effort };
}
