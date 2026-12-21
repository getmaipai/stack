import { expect, test } from "bun:test";
import { runVoiceCueBench, type VoiceBenchClip, type VoiceCueTagger } from "../scripts/bench/voice-tone/run";

const clips: VoiceBenchClip[] = [
  { file: "laugh-near.wav", cues: ["laugh"], effort: "normal", distance_m: 1, mic: "usb" },
  { file: "laugh-far.wav", cues: ["laugh"], effort: "normal", distance_m: 2, mic: "usb" },
  { file: "plain-near.wav", cues: [], effort: "normal", distance_m: 1, mic: "usb" },
];
const tagger: VoiceCueTagger = {
  async score(clip) {
    return clip.file === "laugh-near.wav" ? [{ cue: "laugh", score: 0.8 }] : clip.file === "plain-near.wav" ? [{ cue: "laugh", score: 0.2 }] : [];
  },
};

test("voice cue bench reports known counts, sweeps thresholds, and applies 1 m verdict", async () => {
  const report = await runVoiceCueBench(clips, tagger, [0.1, 0.3, 0.5]);
  const laugh = report.cues.find((cue) => cue.cue === "laugh")!;
  expect(laugh.metrics.find((metric) => metric.distance_m === 1 && metric.mic === "usb")).toMatchObject({ positives: 1, true_positives: 1, negatives: 1, false_positives: 0, recall: 1, false_rate: 0 });
  expect(laugh.best_threshold).toBe(0.5);
  expect(laugh.verdict).toBe("PASS");
  expect(report.text).toContain("Verdict: PASS laugh");
});
