// Makes the two-voice regression clips from macOS computer voices (`say`), 16 kHz mono 16-bit.
// Never put a recording of a person here. Run on a Mac: bun run scripts/make-voice-separate-fixtures.ts
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeWave } from "../src/speech/audio";

const OUT = join(import.meta.dir, "..", "tests", "fixtures", "voice-separate");
const RATE = 16_000;
const CLIPS = [
  { name: "3s-a", voice: "Samantha", seconds: 3, text: "Hey Reachy, what is the weather going to be like tomorrow morning" },
  { name: "3s-b", voice: "Daniel", seconds: 3, text: "Breaking news this evening, officials say the bridge will stay closed" },
  { name: "5s-a", voice: "Karen", seconds: 5, text: "Hey Reachy, I really love this movie, remember that for me and play it again on Saturday night" },
  { name: "5s-b", voice: "Fred", seconds: 5, text: "Coming up after the break, our panel argues about the playoffs and who deserves the award this season" },
];

const work = mkdtempSync(join(tmpdir(), "voice-fixtures-"));
mkdirSync(OUT, { recursive: true });
const run = (command: string[]) => { const done = Bun.spawnSync(command); if (done.exitCode !== 0) throw new Error(`${command[0]} failed: ${done.stderr}`); };
for (const clip of CLIPS) {
  const aiff = join(work, `${clip.name}.aiff`);
  const wav = join(work, `${clip.name}.wav`);
  run(["say", "-v", clip.voice, "-o", aiff, clip.text]);
  run(["afconvert", "-f", "WAVE", "-d", `LEI16@${RATE}`, "-c", "1", aiff, wav]);
  const spoken = decodeWave(new Uint8Array(readFileSync(wav))).samples;
  // Exactly `seconds` long, repeating a short sentence, at one common level.
  const samples = Float32Array.from({ length: clip.seconds * RATE }, (_, i) => spoken[i % spoken.length]!);
  const gain = 0.08 / Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write("RIFF", 0); out.writeUInt32LE(out.length - 8, 4); out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(RATE, 24); out.writeUInt32LE(RATE * 2, 28);
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write("data", 36); out.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((x, i) => out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x * gain)) * 32767), 44 + i * 2));
  writeFileSync(join(OUT, `${clip.name}.wav`), out);
}
rmSync(work, { recursive: true, force: true });
console.log(`Wrote ${CLIPS.length} clips to ${OUT}`);
