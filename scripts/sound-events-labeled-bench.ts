// SCENE-SOUND-BENCH-01: precision and recall per class, and false alarms per hour, of the real sound-events route on a labeled set.
// The set is built here from the repo's own speech fixture plus ffmpeg-synthesized tones and noise (no commercial audio). Run by
// scripts/prove-sound-events.sh against an isolated daemon: bun scripts/sound-events-labeled-bench.ts BASE DATA_DIR SPEECH_WAV OUT_MD
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Label = "speech" | "silence" | "white-noise" | "pink-noise" | "tone" | "beep" | "speech-in-noise";
export const LABELS: readonly Label[] = ["speech", "silence", "white-noise", "pink-noise", "tone", "beep", "speech-in-noise"];
/** What the route should answer for each label. The route reports a closed set of home-alarm classes (appliance_beep, smoke_alarm and so on), so
 * only a beep has a positive answer here; every other label is a sound the route must stay silent on, and any event there is a false alarm. */
export const ACCEPT: Record<Label, RegExp | null> = {
  speech: null,
  silence: null,
  "white-noise": null,
  "pink-noise": null,
  tone: null,
  beep: /appliance_beep|beep|smoke_alarm|alarm/i,
  "speech-in-noise": null,
};
export interface Clip { label: Label; seconds: number; pcm: Buffer }
export interface Outcome { label: Label; top: string | null; events: string[]; correct: boolean }
export interface Row { label: Label; clips: number; correct: number; accuracy: number; reported: Record<string, number> }

/** Pure scoring, tested without a daemon. */
export function judge(label: Label, events: Array<{ class: string; score: number }>): Outcome {
  const names = events.map((e) => e.class);
  const accept = ACCEPT[label];
  const correct = accept === null ? names.length === 0 : names.some((n) => accept.test(n));
  return { label, top: names[0] ?? null, events: names, correct };
}
export interface Summary { rows: Row[]; classPrecision: Record<string, { reported: number; right: number }>; falseAlarmsPerHour: number; negativeClips: number }
export function summarize(outcomes: Outcome[], secondsPerClip: number): Summary {
  const rows: Row[] = LABELS.map((label) => {
    const mine = outcomes.filter((o) => o.label === label);
    const correct = mine.filter((o) => o.correct).length;
    const reported: Record<string, number> = {};
    for (const o of mine) for (const n of new Set(o.events)) reported[n] = (reported[n] ?? 0) + 1;
    return { label, clips: mine.length, correct, accuracy: mine.length ? correct / mine.length : 0, reported };
  });
  // Precision per route class: of the clips where the route reported that class, how many were a label that should have it.
  const classPrecision: Record<string, { reported: number; right: number }> = {};
  for (const o of outcomes) for (const n of new Set(o.events)) {
    const entry = (classPrecision[n] ??= { reported: 0, right: 0 });
    entry.reported++;
    const accept = ACCEPT[o.label];
    if (accept !== null && accept.test(n)) entry.right++;
  }
  const negatives = outcomes.filter((o) => ACCEPT[o.label] === null);
  const alarms = negatives.filter((o) => o.events.length > 0).length;
  const hours = (negatives.length * secondsPerClip) / 3600;
  return { rows, classPrecision, negativeClips: negatives.length, falseAlarmsPerHour: hours ? alarms / hours : 0 };
}
export function table(s: Summary, secondsPerClip: number, modelId: string): string {
  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
  const classes = Object.entries(s.classPrecision);
  return [
    `# Sound-event bench (SCENE-SOUND-BENCH-01)`, ``,
    `Model: ${modelId}. Labeled set built from the repo speech fixture plus ffmpeg tones and noise, ${secondsPerClip} s per clip, 16 kHz mono.`,
    `The route answers with a closed set of home-alarm classes, so a beep should read as an alarm class and every other sound should produce no event.`, ``,
    `| Label | Expected | Clips | Correct | Accuracy | Events the route reported (clips) |`, `|---|---|---|---|---|---|`,
    ...s.rows.map((r) => `| ${r.label} | ${ACCEPT[r.label] ? "an alarm class" : "no event"} | ${r.clips} | ${r.correct} | ${pct(r.accuracy)} | ${Object.entries(r.reported).map(([k, v]) => `${k} (${v})`).join(", ") || "none"} |`), ``,
    `Precision per class the route reported: ${classes.length ? classes.map(([k, v]) => `${k} ${pct(v.right / v.reported)} (${v.right} of ${v.reported})`).join("; ") : "the route reported no class"}.`, ``,
    `False alarms on sounds that should stay silent (speech, silence, noise, tones, speech in noise): ${s.falseAlarmsPerHour.toFixed(1)} per hour over ${s.negativeClips} clips of ${secondsPerClip} s.`, ``,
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
  const md = table(s, seconds, MODEL_ID);
  writeFileSync(outMd, md);
  writeFileSync(outMd.replace(/\.md$/, ".json"), JSON.stringify({ model: MODEL_ID, rows: s.rows, classPrecision: s.classPrecision, falseAlarmsPerHour: s.falseAlarmsPerHour, detail }, null, 1));
  console.log(md);
}
