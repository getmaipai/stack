// PERCEPT-53: a live utterance's reply says how sure the language reading is (0 to 1), so Home switches the voice only on a confident read.
import { expect, test } from "bun:test";
import { languageConfidenceOfText, languageOfText } from "@/speech/language";
import { withDetectedLanguage } from "@/routes/v1";

const reply = (text: string) => new Response(JSON.stringify({ text }), { status: 200, headers: { "content-type": "application/json" } });

test("a full Spanish sentence is a confident es and a one-word reply is not", async () => {
  const body = await (await withDetectedLanguage(reply("hola gracias ahora todo el tiempo muy bien en la familia"), true)).json() as { detected_language: string; language_confidence: number };
  expect(body.detected_language).toBe("es");
  expect(body.language_confidence).toBeGreaterThanOrEqual(0.85);
  const short = await (await withDetectedLanguage(reply("sí"), true)).json() as { detected_language: string; language_confidence: number };
  expect(short.language_confidence).toBeLessThan(0.85);
});

test("an undecided reading has confidence 0, and a mixed one is lower than a clean one", () => {
  expect(languageOfText("hmm")).toBe("und");
  expect(languageConfidenceOfText("hmm")).toBe(0);
  expect(languageConfidenceOfText("the dog is in the house with you and the cat")).toBeGreaterThan(languageConfidenceOfText("the dog con el perro and the cat"));
});

test("nothing is added when the multilingual model did not hear it", async () => {
  expect(await (await withDetectedLanguage(reply("por favor enciende la luz"), false)).json()).not.toHaveProperty("language_confidence");
});
