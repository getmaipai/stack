import { expect, test } from "bun:test";
import { buildSet, judge, summarize, table } from "../../scripts/sound-events-labeled-bench";

test("silence is correct only with no event, other labels need a class of their family", () => {
  expect(judge("silence", []).correct).toBe(true);
  expect(judge("silence", [{ class: "Speech", score: 0.9 }]).correct).toBe(false);
  expect(judge("speech", [{ class: "Male speech, man speaking", score: 0.8 }]).correct).toBe(true);
  expect(judge("speech", [{ class: "White noise", score: 0.8 }]).correct).toBe(false);
  expect(judge("beep", []).correct).toBe(false);
});

test("precision counts every clip the route answered with a label's family, false alarms per hour come from silent clips", () => {
  const outcomes = [
    judge("speech", [{ class: "Speech", score: 0.9 }]),
    judge("speech-in-noise", [{ class: "Speech", score: 0.6 }]),
    judge("white-noise", [{ class: "White noise", score: 0.9 }]),
    judge("silence", []),
    judge("silence", [{ class: "Hum", score: 0.4 }]),
  ];
  const s = summarize(outcomes, 2);
  const speech = s.rows.find((r) => r.label === "speech")!;
  expect(speech.recall).toBe(1);
  expect(speech.predicted).toBe(2);
  expect(speech.precision).toBe(0.5);
  expect(s.silenceClips).toBe(2);
  expect(s.falseAlarmsPerHour).toBeCloseTo(1 / ((2 * 2) / 3600), 5);
  expect(table(s.rows, s.falseAlarmsPerHour, s.silenceClips, 2, "m")).toContain("| speech | 1 | 1 | 100% | 2 | 50% |");
});

test("the labeled set has every label, the right length and real audio for the noisy ones", async () => {
  const set = await buildSet(`${import.meta.dir}/../src/speech/fixtures/clover-two-seconds.wav`, 2, 2);
  expect(set.length).toBe(14);
  for (const clip of set) expect(clip.pcm.length).toBe(16000 * 2 * 2);
  const energy = (b: Buffer) => { let e = 0; for (let i = 0; i < b.length; i += 2) e += Math.abs(b.readInt16LE(i)); return e; };
  expect(energy(set.find((c) => c.label === "silence")!.pcm)).toBe(0);
  expect(energy(set.find((c) => c.label === "white-noise")!.pcm)).toBeGreaterThan(1000);
  expect(energy(set.find((c) => c.label === "beep")!.pcm)).toBeGreaterThan(1000);
});
