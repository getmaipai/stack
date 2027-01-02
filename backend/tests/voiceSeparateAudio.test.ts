// The real network on computer-voice mixes. It runs when the Voice separation
// part is installed in this run's data folder, or when VOICE_SEPARATE_TEST_PYTHON
// and VOICE_SEPARATE_TEST_MODEL name an interpreter with the locked set and the
// checkpoint; otherwise it is skipped and says so.
import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { VoiceSeparateService } from "@/separate/separate";
import { spawnVoiceSeparateWorker, voiceSeparateCheckpoint, voiceSeparateEnvironmentReady } from "@/separate/worker";
import { decodeWave } from "@/speech/audio";
import { b64, wav } from "./helpers/voiceSeparateFake";

const FIXTURES = join(import.meta.dir, "fixtures", "voice-separate");
const python = process.env.VOICE_SEPARATE_TEST_PYTHON;
const model = process.env.VOICE_SEPARATE_TEST_MODEL;
const installed = Boolean(python && model) || (voiceSeparateEnvironmentReady() && voiceSeparateCheckpoint() !== null);
if (!installed) console.warn("voiceSeparateAudio: skipped, the Voice separation engine is not installed (set VOICE_SEPARATE_TEST_PYTHON and VOICE_SEPARATE_TEST_MODEL to run it).");

const clip = (name: string) => decodeWave(new Uint8Array(readFileSync(join(FIXTURES, `${name}.wav`)))).samples;

/** How much of `source` is in `heard`: the absolute correlation, whatever the level. */
function likeness(heard: Float32Array, source: Float32Array): number {
  let dot = 0, a = 0, b = 0;
  for (let i = 0; i < source.length; i++) { dot += heard[i]! * source[i]!; a += heard[i]! ** 2; b += source[i]! ** 2; }
  return Math.abs(dot) / Math.sqrt(a * b);
}

test("the clips are small 16 kHz mono files", () => {
  for (const name of ["3s-a", "3s-b", "5s-a", "5s-b"]) {
    const file = join(FIXTURES, `${name}.wav`);
    expect(statSync(file).size).toBeLessThan(500_000);
    expect(decodeWave(new Uint8Array(readFileSync(file))).sampleRate).toBe(16_000);
  }
});

test.skipIf(!installed)("each separated stream is closer to its own speaker than the mix is", async () => {
  const service = new VoiceSeparateService({
    installed: () => true,
    ensureEnvironment: async () => {},
    hold: async () => ({ release() {} }),
    spawn: () => spawnVoiceSeparateWorker(python, model),
    embed: async () => null,
    embeddingDim: 192,
    log: () => {},
  });
  try {
    for (const pair of ["3s", "5s"]) {
      const sources = [clip(`${pair}-a`), clip(`${pair}-b`)];
      const mix = Float32Array.from(sources[0]!, (x, i) => x + sources[1]![i]!);
      const reply = await service.separate(b64(wav(mix)));
      const streams = reply.streams.map((s) => decodeWave(new Uint8Array(Buffer.from(s.audio_base64, "base64"))).samples);
      const straight = likeness(streams[0]!, sources[0]!) + likeness(streams[1]!, sources[1]!);
      const crossed = likeness(streams[1]!, sources[0]!) + likeness(streams[0]!, sources[1]!);
      const ordered = straight >= crossed ? streams : [streams[1]!, streams[0]!];
      ordered.forEach((stream, i) => {
        expect(stream.length).toBe(mix.length);
        const own = likeness(stream, sources[i]!);
        expect(own).toBeGreaterThan(likeness(mix, sources[i]!) + 0.15);
        expect(own).toBeGreaterThan(likeness(stream, sources[1 - i]!) * 2);
      });
    }
  } finally { service.stop(); }
}, 120_000);
