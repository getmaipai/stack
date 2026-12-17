// PERCEPT-04: the pose bench passes only with every candidate measured on every posture and ten action pairs.
import { expect, test } from "bun:test";
import { nearestAction, problems, shape, summarize, type PoseBench } from "../../scripts/bench/poseBench";

const posture = (right: number) => Object.fromEntries(["standing", "sitting", "lying", "fall"].map((name) => [name, { frames: 10, right }]));
const pairs = Array.from({ length: 10 }, (_, i) => ({ pair: `pair-${i}`, clips: 4, landmarks: 3, vision: 2 }));
const good: PoseBench = summarize({ apple: posture(9), movenet: posture(7), vitpose: posture(8) }, pairs);

test("a complete result keeps the most accurate finder and action method", () => {
  expect(problems(good)).toEqual([]);
  expect(good.kept).toBe("apple");
  expect(good.actionMethod).toBe("landmarks");
});

test("a missing candidate, too few frames, too few pairs or a wrong choice do not pass", () => {
  expect(problems(null)).not.toEqual([]);
  expect(problems({ ...good, posture: { apple: posture(9) } })).not.toEqual([]);
  expect(problems({ ...good, posture: { ...good.posture, apple: { ...posture(9), fall: { frames: 1, right: 1 } } } })).not.toEqual([]);
  expect(problems({ ...good, actions: pairs.slice(0, 9) })).not.toEqual([]);
  expect(problems({ ...good, kept: "movenet" })).not.toEqual([]);
});

test("the nearest clip by body shape names the action, whatever the size or place of the person", () => {
  const up = { nose: { x: 0.5, y: 0.1, confidence: 1 }, left_hip: { x: 0.5, y: 0.5, confidence: 1 }, left_wrist: { x: 0.5, y: 0.12, confidence: 1 } };
  const down = { ...up, left_wrist: { x: 0.5, y: 0.7, confidence: 1 } };
  const small = Object.fromEntries(Object.entries(up).map(([name, j]) => [name, { ...j, x: j.x / 2 + 0.1, y: j.y / 2 + 0.3 }]));
  expect(nearestAction(shape(small), [{ action: "drinking", shape: shape(up) }, { action: "resting", shape: shape(down) }])).toBe("drinking");
});
