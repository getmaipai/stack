// SCENE-SOUND-BENCH-01: precision and recall per class, and false alarms per hour, of the real sound-events route on a labeled set.
// The set is built here from the repo's own speech fixture plus ffmpeg-synthesized tones and noise (no commercial audio). Run by
// scripts/prove-sound-events.sh against an isolated daemon: bun scripts/sound-events-labeled-bench.ts BASE DATA_DIR SPEECH_WAV OUT_MD
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Label = "speech" | "silence" | "white-noise" | "pink-noise" | "tone" | "beep" | "speech-in-noise";
export const LABELS: readonly Label[] = ["speech", "silence", "white-noise", "pink-noise", "tone", "beep", "speech-in-noise"];
/** The route's class names that count as a correct answer for each label (case-insensitive). Silence is correct only with no event at all. */
export const ACCEPT: Record<Label, RegExp | null> = {
  speech: /speech|conversation|narration|monologue|male|female|child|whisper|talk/i,
  silence: null,
  "white-noise": /white noise|static|hiss|noise/i,
  "pink-noise": /pink noise|noise|hiss|rain|static/i,
  tone: /tone|sine|hum|beep|bleep|buzz/i,
  beep: /beep|bleep|alarm|buzz|tone/i,
  "speech-in-noise": /speech|conversation|narration|male|female|child|talk/i,
};
export interface Clip { label: Label; seconds: number; pcm: Buffer }
export interface Outcome { label: Label; top: string | null; events: string[]; correct: boolean }
export interface Row { label: Label; clips: number; correct: number; recall: number; predicted: number; precision: number | null }

/** Pure scoring, tested without a daemon. */
export function judge(label: Label, events: Array<{ class: string; score: number }>): Outcome {
  const names = events.map((e) => e.class);
  const accept = ACCEPT[label];
  const correct = accept === null ? names.length === 0 : names.some((n) => accept.test(n));
  return { label, top: names[0] ?? null, events: names, correct };
}
export function summarize(outcomes: Outcome[], secondsPerClip: number): { rows: Row[]; falseAlarmsPerHour: number; silenceClips: number } {
  const rows: Row[] = LABELS.map((label) => {
    const mine = outcomes.filter((o) => o.label === label);
    const correct = mine.filter((o) => o.correct).length;
    // Precision of "the route said this label": among every clip the route answered with this label's class, how many truly were that label.
    const accept = ACCEPT[label];
    const said = outcomes.filter((o) => (accept === null ? o.events.length === 0 : o.events.some((n) => accept.test(n))));
    const right = said.filter((o) => o.label === label).length;
    return { label, clips: mine.length, correct, recall: mine.length ? correct / mine.length : 0, predicted: said.length, precision: said.length ? right / said.length : null };
  });
  const silence = outcomes.filter((o) => o.label === "silence");
  const alarms = silence.filter((o) => o.events.length > 0).length;
  const hours = (silence.length * secondsPerClip) / 3600;
  return { rows, silenceClips: silence.length, falseAlarmsPerHour: hours ? alarms / hours : 0 };
}
export function table(rows: Row[], falseAlarmsPerHour: number, silenceClips: number, secondsPerClip: number, modelId: string): string {
  const pct = (n: number | null) => (n === null ? "n/a (never answered)" : `${(n * 100).toFixed(0)}%`);
  return [
    `# Sound-event bench (SCENE-SOUND-BENCH-01)`, ``,
    `Model: ${modelId}. Labeled set built from the repo speech fixture plus ffmpeg tones and noise, ${secondsPerClip} s per clip, 16 kHz mono.`, ``,
    `| Label | Clips | Correct | Recall | Route said it | Precision |`, `|---|---|---|---|---|---|`,
    ...rows.map((r) => `| ${r.label} | ${r.clips} | ${r.correct} | ${pct(r.recall)} | ${r.predicted} | ${pct(r.precision)} |`), ``,
    `False alarms on silence: ${falseAlarmsPerHour.toFixed(1)} per hour (${silenceClips} silent clips of ${secondsPerClip} s).`, ``,
    `Note: the labels are coarse on purpose (the model tags AudioSet classes); a miss here means the route's class names did not include the label's family, listed per clip in the JSON next to this file.`, ``,
  ].join("\n");
}

const SR = 16000;
async function synth(args: string[], seconds: number): Promise<Buffer> {
  const out = await Bun.$`ffmpeg -v error -f lavfi -i ${args[0]!} -t ${seconds} -ac 1 -ar ${SR} -f s16le -`.quiet().nothrow();
  if (out.exitCode !== 0) throw new Error(`ffmpeg failed: ${out.stderr.toString()}`);
  return Buffer.from(out.stdout);
}
function wavPcm(path: string): Buffer {
  const wav = readFileSync(path);
  let off = 12;
  while (off + 8 <= wav.length) {
    const tag = wav.toString("ascii", off, off + 4), size = wav.readUInt32LE(off + 4);
    if (tag === "data") return wav.subarray(off + 8, off + 8 + size);
    off += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}
function mix(a: Buffer, b: Buffer, gainB: number): Buffer {
  const n = Math.min(a.length, b.length) >> 1, out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(a.readInt16LE(i * 2) + b.readInt16LE(i * 2) * gainB))), i * 2);
  return out;
}
export async function buildSet(speechWav: string, perLabel: number, seconds: number): Promise<Clip[]> {
  const speech = wavPcm(speechWav).subarray(0, SR * 2 * seconds);
  const clips: Clip[] = [];
  for (let i = 0; i < perLabel; i++) {
    const level = 0.15 + 0.07 * i;
    clips.push({ label: "speech", seconds, pcm: Buffer.from(speech) });
    clips.push({ label: "silence", seconds, pcm: Buffer.alloc(SR * 2 * seconds) });
    clips.push({ label: "white-noise", seconds, pcm: await synth([`anoisesrc=color=white:amplitude=${level}:seed=${i + 1}`], seconds) });
    clips.push({ label: "pink-noise", seconds, pcm: await synth([`anoisesrc=color=pink:amplitude=${level}:seed=${i + 11}`], seconds) });
    clips.push({ label: "tone", seconds, pcm: await synth([`sine=frequency=${220 + 110 * i}:sample_rate=${SR}`], seconds) });
    clips.push({ label: "beep", seconds, pcm: await synth([`sine=frequency=${880 + 100 * i}:beep_factor=4:sample_rate=${SR}`], seconds) });
    const noise = await synth([`anoisesrc=color=pink:amplitude=0.2:seed=${i + 31}`], seconds);
    clips.push({ label: "speech-in-noise", seconds, pcm: mix(speech, noise, 0.3 + 0.1 * i) });
  }
  return clips;
}

if (import.meta.main) {
  const [base, data, speechWav, outMd] = Bun.argv.slice(2);
  if (!base || !data || !speechWav || !outMd) throw new Error("Usage: sound-events-labeled-bench.ts BASE DATA_DIR SPEECH_WAV OUT_MD");
  const MODEL_ID = "zipformer-small-audio-tagging-2024-04-15";
  const token = readFileSync(join(data, "keys/home-view-token"), "utf8").trim();
  const headers = { "content-type": "audio/pcm;format=s16le;channels=1", "x-maipai-home-token": token };
  const seconds = 2, perLabel = 6;
  const clips = await buildSet(speechWav, perLabel, seconds);
  const outcomes: Outcome[] = [];
  const detail: Array<{ label: Label; events: Array<{ class: string; score: number }> }> = [];
  for (const clip of clips) {
    const res = await fetch(`${base}/v1/audio/events?sampleRate=${SR}`, { method: "POST", headers, body: clip.pcm });
    if (!res.ok) throw new Error(`events route returned ${res.status}: ${await res.text()}`);
    const events = ((await res.json()) as { events: Array<{ class: string; score: number }> }).events;
    detail.push({ label: clip.label, events });
    outcomes.push(judge(clip.label, events));
  }
  const s = summarize(outcomes, seconds);
  const md = table(s.rows, s.falseAlarmsPerHour, s.silenceClips, seconds, MODEL_ID);
  writeFileSync(outMd, md);
  writeFileSync(outMd.replace(/\.md$/, ".json"), JSON.stringify({ model: MODEL_ID, rows: s.rows, falseAlarmsPerHour: s.falseAlarmsPerHour, detail }, null, 1));
  console.log(md);
}
