import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { chooseReference, deleteDataset, prepareClips, readDataset, spansFromSilences, trainingAdvice, VOICE_DATASETS_DIR, type PrepDeps } from "@/speech/clipPrep";

const options = { silenceDb: -35, minGapSeconds: 0.3, minPieceSeconds: 0.8, maxPieceSeconds: 12, referenceMinSeconds: 3, referenceMaxSeconds: 30, neededSeconds: 600 };
const made: string[] = [];
afterEach(() => { for (const id of made.splice(0)) deleteDataset(id); });

test("speech between silences becomes pieces; short ones are dropped and long ones are cut in equal parts", () => {
  const spans = spansFromSilences(40, [{ start: 5, end: 6 }, { start: 6.5, end: 7 }, { start: 8, end: 30 }, { start: 30, end: 30 }], options);
  void spans;
  expect(spans.map((span) => [Math.round(span.start * 10) / 10, Math.round(span.end * 10) / 10])).toEqual([[0, 5], [7, 8], [30, 40]]);
});
test("the reference takes the longest pieces up to the longest allowed and is null when too short", () => {
  const pieces = [{ file: "a", seconds: 10, text: "one" }, { file: "b", seconds: 15, text: "two" }, { file: "c", seconds: 9, text: "three" }, { file: "d", seconds: 4, text: "" }];
  expect(chooseReference(pieces, options)?.map((piece) => piece.file)).toEqual(["a", "b"]);
  expect(chooseReference([{ file: "x", seconds: 1.5, text: "hi" }], options)).toBeNull();
});
test("advice says how much more clean speech is needed", () => {
  expect(trainingAdvice(125.04, 600)).toEqual({ clean_seconds: 125, needed_seconds: 600, more_seconds: 475, enough: false });
  expect(trainingAdvice(700, 600).enough).toBe(true);
});

function fakeDeps(spoken: Record<string, string>): PrepDeps {
  return {
    convert: async (_input, output) => { writeFileSync(output, new Uint8Array([82, 73, 70, 70])); },
    silences: async () => ({ duration: 20, silences: [{ start: 6, end: 7 }, { start: 13, end: 14 }] }),
    isolate: async (_inputs, outputs) => { for (const file of outputs) writeFileSync(file, new Uint8Array([1, 2, 3])); },
    transcribe: async () => { const next = Object.keys(spoken)[Object.keys(spoken).length ? 0 : 0]; const text = spoken[next!] ?? ""; delete spoken[next!]; return text; },
    join: async (_files, output) => { writeFileSync(output, new Uint8Array([82, 73, 70, 70, 9])); },
  };
}
test("recordings become a dataset with words, a reference and the clean seconds", async () => {
  const id = "ds-aaaaaaaaaaaaaaaa"; made.push(id);
  const result = await prepareClips({ id, clips: [{ name: "one.mp3", bytes: new Uint8Array([1]) }], isolate: true, options }, fakeDeps({ first: "Hello there everyone.", second: "", third: "Nice to meet you." }));
  expect(result).toMatchObject({ dataset: id, pieces: 2, isolated: true, skipped: 0, enough: false });
  expect(result.reference_text).toBe("Hello there everyone. Nice to meet you.");
  expect(result.reference_seconds).toBeGreaterThanOrEqual(3);
  const stored = readDataset(id)!;
  expect(existsSync(join(stored.dir, "reference.wav"))).toBe(true);
  expect(readFileSync(join(stored.dir, "reference.txt"), "utf8")).toBe("Hello there everyone. Nice to meet you.");
  expect(existsSync(join(stored.dir, "work"))).toBe(false);
  expect(VOICE_DATASETS_DIR().length).toBeGreaterThan(0);
  expect(deleteDataset(id)).toBe(true); expect(readDataset(id)).toBeNull();
});
test("an unreadable recording is counted as skipped and isolation is skipped when not installed", async () => {
  const id = "ds-bbbbbbbbbbbbbbbb"; made.push(id);
  const deps = { ...fakeDeps({ a: "Words one." }), isolate: null, convert: async (input: string, output: string) => { if (input.endsWith("raw-1")) throw new Error("bad"); writeFileSync(output, new Uint8Array([1])); } };
  const result = await prepareClips({ id, clips: [{ name: "a", bytes: new Uint8Array([1]) }, { name: "b", bytes: new Uint8Array([2]) }], isolate: true, options }, deps);
  expect(result.skipped).toBe(1); expect(result.isolated).toBe(false);
});
test("a prepare that fails leaves no dataset folder behind", async () => {
  const id = "ds-bbbbbbbbbbbbbbbb"; made.push(id);
  const deps = { ...fakeDeps({ a: "Words one." }), isolate: async () => { throw new Error("isolation broke"); } };
  await expect(prepareClips({ id, clips: [{ name: "a", bytes: new Uint8Array([1]) }], isolate: true, options }, deps)).rejects.toThrow("isolation broke");
  expect(existsSync(join(VOICE_DATASETS_DIR(), id))).toBe(false);
});
