import { expect, test } from "bun:test";
import { mapTagsToVoiceTone, VOICE_TONE_CLASSES } from "@/speech/voiceTone";
import { vocalEffort } from "@/speech/vocalEffort";

test("tone labels exist in the pinned model label file contract", () => {
  // The pinned model's class_labels_indices.csv is distributed with its model archive.
  // Keep this fixture synced to that public label vocabulary; no model call is made.
  const labels = new Set(["Laughter", "Giggle", "Chuckle, chortle", "Belly laugh", "Whispering", "Crying, sobbing", "Whimper", "Sigh", "Shout", "Yell", "Screaming"]);
  const missing: string[] = [];
  for (const group of VOICE_TONE_CLASSES) for (const label of group.labels) if (!labels.has(label)) missing.push(label);
  expect(missing, `Remove and report labels missing from pinned model: ${missing.join(", ")}`).toEqual([]);
});

test("pinned tagger labels map to voice tones at 0.4", () => {
  expect(mapTagsToVoiceTone([{ label: "Laughter", score: 0.7 }], "normal")).toEqual({ cues: [{ cue: "laugh", score: 0.7 }], effort: "normal" });
  expect(mapTagsToVoiceTone([], "whisper")).toEqual({ cues: [{ cue: "whisper", score: 0.6 }], effort: "whisper" });
});

test("vocal effort classifies harmonic, shaped noise and silence", () => {
  const rate = 16_000;
  const harmonic = Float32Array.from({ length: rate }, (_, i) => 0.15 * Math.sin(2 * Math.PI * 200 * i / rate));
  expect(vocalEffort(harmonic, rate)).toBe("normal");
  let state = 17;
  const noise = Float32Array.from({ length: rate }, () => { state = (state * 48271) % 0x7fffffff; return (state / 0x7fffffff - 0.5) * 0.06; });
  expect(vocalEffort(noise, rate)).toBe("whisper");
  expect(vocalEffort(new Float32Array(rate), rate)).toBe("unknown");
});
