// PERCEPT-13: a live utterance's reply carries the language of its words, only from the multilingual model.
import { expect, test } from "bun:test";
import { withDetectedLanguage } from "@/routes/v1";

const reply = (text: string, status = 200) => new Response(JSON.stringify({ text }), { status, headers: { "content-type": "application/json" } });

test("Spanish words are reported as es, and nothing is added otherwise", async () => {
  expect(await (await withDetectedLanguage(reply("por favor enciende la luz de la cocina"), true)).json()).toMatchObject({ detected_language: "es" });
  expect(await (await withDetectedLanguage(reply("por favor enciende la luz de la cocina"), false)).json()).not.toHaveProperty("detected_language");
  expect(await (await withDetectedLanguage(reply("x", 503), true)).json()).not.toHaveProperty("detected_language");
});
