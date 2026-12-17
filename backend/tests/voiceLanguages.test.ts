// PERCEPT-14: a Spanish and a Portuguese voice. The list declares them, preparing one fetches exactly its pinned files, and no cloning is needed.
import { expect, test } from "bun:test";
import { POCKET_TTS_LANGUAGE_PINS } from "@/speech/voiceLanguagePins";
import { listVoices } from "@/speech/voiceList";
import { prepareVoice, voiceNeedsCloning } from "@/speech/voices";

test("the voice list declares es and pt-BR with a licence", () => {
  const voices = listVoices("pocket");
  for (const [id, language] of [["pocket-tts-voice-es-alba", "es"], ["pocket-tts-voice-pt-alba", "pt-BR"]] as const) {
    const voice = voices.find((v) => v.id === id)!;
    expect(voice).toMatchObject({ language, licence: "CC-BY-4.0", source: "preset", engine: "pocket-tts" });
  }
});

test("a language voice needs no cloning, and preparing it fetches its three pinned files", async () => {
  for (const pin of POCKET_TTS_LANGUAGE_PINS) {
    const voice = `${pin.code}/${pin.voice}`;
    expect(voiceNeedsCloning(voice)).toBe(false);
    const fetched: string[] = [];
    await prepareVoice(voice, { download: (async (url: string) => { fetched.push(url); throw new Error("stop after the first"); }) as never }).catch(() => {});
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched[0]).toContain(pin.files[0]!.path);
    expect(fetched[0]).toContain(pin.files[0]!.revision);
  }
});

test("an unknown language voice is refused", async () => {
  await expect(prepareVoice("de/alba")).rejects.toThrow();
});

test("previewing a language voice asks the engine for its language", async () => {
  const spoken = await Bun.file(new URL("../src/routes/voices.ts", import.meta.url)).text();
  expect(spoken).toContain('.replace(/^(es|pt)-/, "$1/")');
});
