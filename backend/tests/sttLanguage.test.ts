// PERCEPT-13: the language of a transcript is read from its words, and Spanish and Portuguese recordings are no longer refused when Parakeet v3 is installed.
import { expect, test } from "bun:test";
import { languageOfText, recordingLanguages } from "@/speech/language";

test("Spanish, Portuguese and English are told apart from their words", () => {
  expect(languageOfText("Esto parece tener sentido, ya que en la Tierra no se percibe su movimiento, ¿cierto?")).toBe("es");
  expect(languageOfText("mañana vamos a la playa con los niños")).toBe("es");
  expect(languageOfText("Isso parece fazer sentido, já que na Terra não se percebe o seu movimento, certo?")).toBe("pt");
  expect(languageOfText("amanhã nós vamos à praia com as crianças")).toBe("pt");
  expect(languageOfText("This seems to make sense, since you do not notice the movement of the Earth.")).toBe("en");
});

test("too little or ambiguous text is unsure", () => {
  for (const text of ["", "ok", "Marlow", "no no no", "1 2 3"]) expect(languageOfText(text)).toBe("und");
});

test("which languages a recording may ask for depends on the installed model", () => {
  expect(recordingLanguages(false)).toEqual(["en", "en-US", "en-GB", "English"]);
  for (const tag of ["en", "es", "es-419", "pt", "pt-BR"]) expect(recordingLanguages(true)).toContain(tag);
});
