import { afterEach, expect, test } from "bun:test";
import { __forgetTranscriptsForTests, recallTranscript, rememberTranscript } from "./service";

afterEach(() => __forgetTranscriptsForTests());

test("a remembered transcript is handed back for a while, then forgotten", () => {
  const sha = "a".repeat(64);
  expect(recallTranscript(sha)).toBeNull();
  rememberTranscript(sha, [{ start: 0, end: 2, text: "Hello there." }]);
  expect(recallTranscript(sha)).toEqual([{ start: 0, end: 2, text: "Hello there." }]);
  expect(recallTranscript(sha, Date.now() + 3 * 60 * 60 * 1000)).toBeNull();
  expect(recallTranscript(sha)).toBeNull();
});

test("only the last few are kept", () => {
  for (let i = 0; i < 10; i++) rememberTranscript(String(i).padStart(64, "0"), [{ start: 0, end: 1, text: `ep${i}` }]);
  expect(recallTranscript("0".padStart(64, "0"))).toBeNull();
  expect(recallTranscript("9".padStart(64, "0"))).toEqual([{ start: 0, end: 1, text: "ep9" }]);
});
