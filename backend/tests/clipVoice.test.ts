import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeMouthWave } from "@/speech/mouthTimings";
import { CLIP_VOICES, STARTER_CLIP_WORDS, clipVoiceFor, sentencesOf, speakLines } from "@/video/clipVoice";
import { STARTER_VOICE_SLOTS } from "@/speech/starterVoices";

const out = () => join(mkdtempSync(join(tmpdir(), "clip-voice-")), "spoken.wav");
/** Half a second of sound at the engine's rate: what one spoken sentence comes back as. */
const sentencePcm = () => new Uint8Array(24_000).fill(40);

describe("the Stack's voice for a clip's lines", () => {
  test("lines are spoken one sentence at a time", () => {
    expect(sentencesOf(["A small habit helps. Start tomorrow!", "  Ready?  ", "..."])).toEqual(["A small habit helps.", "Start tomorrow!", "Ready?"]);
  });
  test("a higher voice in the clip gets the woman's starter clip, a lower one the man's, and no pitch the woman's", () => {
    expect(clipVoiceFor(210).id).toBe("starter-clear-even-us"); expect(clipVoiceFor(120).id).toBe("starter-easygoing-us"); expect(clipVoiceFor(null).id).toBe("starter-clear-even-us");
    for (const voice of Object.values(CLIP_VOICES)) expect(STARTER_VOICE_SLOTS.find((slot) => slot.id === voice.id)?.clip).toBeTruthy();
    expect(STARTER_VOICE_SLOTS.find((slot) => slot.id === CLIP_VOICES.woman.id)!.gender).toBe("female"); expect(STARTER_VOICE_SLOTS.find((slot) => slot.id === CLIP_VOICES.man.id)!.gender).toBe("male");
  });
  test("each sentence is spoken with the pinned clip served on loopback, and the sentences are joined with a pause into one 24 kHz file", async () => {
    const file = out(), asked: Array<{ text: string; url: string }> = []; let clipBytes = 0;
    const result = await speakLines({ lines: ["Good morning. Let us begin."], pitchHz: 118, out: file, engineReady: () => true,
      speak: async (text, url) => { asked.push({ text, url }); clipBytes = (await (await fetch(url)).arrayBuffer()).byteLength; return sentencePcm(); } });
    expect(result).toEqual({ ok: true, voice: "starter-easygoing-us", sentences: 2 });
    expect(asked.map((a) => a.text)).toEqual(["Good morning.", "Let us begin."]);
    expect(asked[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/starter-easygoing-us\.flac$/); expect(clipBytes).toBe(STARTER_VOICE_SLOTS.find((slot) => slot.id === "starter-easygoing-us")!.clip!.bytes);
    const { samples, sampleRate } = decodeMouthWave(new Uint8Array(readFileSync(file)));
    expect(sampleRate).toBe(24_000); expect(samples.length).toBe(12_000 + 7_200 + 12_000);
    // The clip is no longer served once the lines are spoken.
    await expect(fetch(asked[0]!.url)).rejects.toThrow();
  });
  test("another voice engine, no lines, or a sentence that fails gives no voice and says why", async () => {
    expect(await speakLines({ lines: ["Hello."], pitchHz: 200, out: out(), engineReady: () => false })).toEqual({ ok: false, code: "no_voice_engine" });
    expect(await speakLines({ lines: ["  "], pitchHz: 200, out: out(), engineReady: () => true })).toEqual({ ok: false, code: "no_lines" });
    expect(await speakLines({ lines: ["Hello. Again."], pitchHz: 200, out: out(), engineReady: () => true, speak: async (text) => text === "Again." ? null : sentencePcm() })).toEqual({ ok: false, code: "failed" });
  });
  test("the words of the starter clips are sent with them, so the engine does not have to listen first", () => { expect(STARTER_CLIP_WORDS).toContain("the kettle's already boiled"); });
});
