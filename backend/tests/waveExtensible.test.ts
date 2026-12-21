// Converters write plain 16-bit audio with the "extensible" WAV header above 48 kHz; the recognizer must read it, or a
// voice made from such a recording never gets its words.
import { expect, test } from "bun:test";
import { decodeWave, WaveFormatError } from "@/speech/audio";

function wave(samples: number[], subFormat: number): Uint8Array {
  const data = samples.length * 2, bytes = new Uint8Array(68 + data), view = new DataView(bytes.buffer);
  const tag = (at: number, text: string) => bytes.set(new TextEncoder().encode(text), at);
  tag(0, "RIFF"); view.setUint32(4, 60 + data, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 40, true);
  view.setUint16(20, 0xfffe, true); view.setUint16(22, 1, true); view.setUint32(24, 192_000, true); view.setUint32(28, 384_000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint16(36, 22, true); view.setUint16(38, 16, true);
  view.setUint16(44, subFormat, true); tag(60, "data"); view.setUint32(64, data, true);
  samples.forEach((sample, index) => view.setInt16(68 + index * 2, sample, true));
  return bytes;
}

test("an extensible header holding 16-bit PCM is read", () => {
  const decoded = decodeWave(wave([16384, -16384], 1));
  expect(decoded.sampleRate).toBe(192_000);
  expect(Array.from(decoded.samples)).toEqual([0.5, -0.5]);
});

test("an extensible header holding anything else is still refused", () => {
  expect(() => decodeWave(wave([0], 3))).toThrow(WaveFormatError);
});
