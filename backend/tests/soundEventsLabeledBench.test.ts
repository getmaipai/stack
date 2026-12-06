import { expect, test } from "bun:test";
import { buildSet, judge, summarize, table } from "../../scripts/sound-events-labeled-bench";

test("a beep must read as an alarm class and every other sound must produce no event", () => {
  expect(judge("silence", []).correct).toBe(true);
  expect(judge("speech", [{ class: "smoke_alarm", score: 0.9 }]).correct).toBe(false);
  expect(judge("beep", [{ class: "appliance_beep", score: 0.8 }]).correct).toBe(true);
  expect(judge("beep", []).correct).toBe(false);
});

test("per-class precision and false alarms per hour come from the labeled outcomes", () => {
  const outcomes = [
    judge("beep", [{ class: "appliance_beep", score: 0.8 }]),
    judge("tone", [{ class: "appliance_beep", score: 0.5 }]),
    judge("silence", []),
    judge("speech", []),
  ];
  const s = summarize(outcomes, 2);
  expect(s.classPrecision.appliance_beep).toEqual({ reported: 2, right: 1 });
  expect(s.negativeClips).toBe(3);
  expect(s.falseAlarmsPerHour).toBeCloseTo(1 / ((3 * 2) / 3600), 5);
  const text = table(s, 2, "m");
  expect(text).toContain("appliance_beep 50% (1 of 2)");
  expect(text).toContain("| beep | an alarm class | 1 | 1 | 100% | appliance_beep (1) |");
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
