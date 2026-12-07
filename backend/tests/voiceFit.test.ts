import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "@/media/run";
import { pcmWav } from "@/video/clipVoice";
import { DUB_TEMPO, PLAIN_TEMPO, fitVoice, matchWords, medianPitch, planDub, speechRuns, voiceLevel } from "@/video/voiceFit";

const RATE = 16_000;
/** A voice that talks during each [from, to] stretch (a tone at `hz`) and is silent in between. */
function talk(seconds: number, stretches: Array<[number, number]>, hz = 200): Float32Array {
  const samples = new Float32Array(Math.round(seconds * RATE));
  for (const [from, to] of stretches) for (let i = Math.round(from * RATE), end = Math.round(to * RATE); i < end; i++) samples[i] = Math.sin((2 * Math.PI * hz * i) / RATE) * 0.4;
  return samples;
}
const wav = (samples: Float32Array): Uint8Array => { const pcm = new Uint8Array(samples.length * 2), view = new DataView(pcm.buffer); samples.forEach((v, i) => view.setInt16(i * 2, Math.round(v * 32767), true)); return pcmWav(pcm, RATE); };
/** Words spread evenly over a stretch, the way the recognizer reports them: each word ends where the next begins. */
function words(text: string, from: number, to: number) { const list = text.split(" "), step = (to - from) / list.length; return list.map((word, i) => ({ text: word, start: from + i * step, end: from + (i + 1) * step })); }
const near = (value: number, want: number, within = 0.03) => expect(Math.abs(value - want)).toBeLessThan(within);

describe("hearing a voice", () => {
  test("the stretches of speech are found, short pauses are bridged and a silent track has none", () => {
    const runs = speechRuns(voiceLevel(talk(4, [[0.5, 1.4], [1.5, 2.0], [2.6, 3.5]]), RATE));
    expect(runs).toHaveLength(2); near(runs[0]!.from, 0.5); near(runs[0]!.to, 2.0); near(runs[1]!.from, 2.6); near(runs[1]!.to, 3.5);
    expect(speechRuns(voiceLevel(new Float32Array(RATE), RATE))).toEqual([]);
  });
  test("the speaker's pitch tells a higher voice from a lower one", () => {
    near(medianPitch(talk(2, [[0.2, 1.8]], 215), RATE)!, 215, 6); near(medianPitch(talk(2, [[0.2, 1.8]], 115), RATE)!, 115, 4);
    expect(medianPitch(new Float32Array(RATE), RATE)).toBeNull();
  });
  test("words are matched in order, whatever the punctuation or case, and extra words on either side are skipped", () => {
    const pairs = matchWords(words("Good morning, everyone. Let us begin today", 0, 4), words("uh good morning everyone let us begin", 0, 4));
    expect([...pairs.entries()]).toEqual([[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6]]);
  });
});

describe("planning the dub", () => {
  // The recording says two sentences at an easy pace; the clip said the same words later and faster.
  const recording = { level: voiceLevel(talk(4, [[0.1, 1.5], [1.9, 3.3]]), RATE), words: [...words("a small habit helps", 0.0, 1.9), ...words("start with one step", 1.9, 3.4)] };
  const clip = { level: voiceLevel(talk(5, [[0.6, 1.6], [2.4, 3.4]]), RATE), words: [...words("a small habit helps", 0.3, 2.2), ...words("start with one step", 2.2, 3.6)] };
  test("each sentence goes where the clip said it and is paced to last as long", () => {
    const plan = planDub(recording, clip, 5);
    expect(plan.aligned).toBe(true); expect(plan.pieces).toHaveLength(2);
    near(plan.pieces[0]!.from, 0.1); near(plan.pieces[0]!.to, 1.5); near(plan.pieces[0]!.at, 0.6); near(plan.pieces[0]!.tempo, 1.4 / 1.0, 0.06);
    near(plan.pieces[1]!.from, 1.9); near(plan.pieces[1]!.at, 2.4); near(plan.pieces[1]!.tempo, 1.35, 0.01);
    for (const piece of plan.pieces) { expect(piece.tempo).toBeLessThanOrEqual(DUB_TEMPO.max); expect(piece.tempo).toBeGreaterThanOrEqual(DUB_TEMPO.min); }
  });
  test("a sentence the clip never said is left out: the voice says what the picture's mouth says", () => {
    const longer = { level: voiceLevel(talk(6, [[0.1, 1.5], [1.9, 3.3], [3.8, 5.2]]), RATE), words: [...recording.words, ...words("then drink some water", 3.4, 5.3)] };
    const plan = planDub(longer, clip, 5);
    expect(plan.aligned).toBe(true); expect(plan.pieces).toHaveLength(2);
    // Even when the clip said only the first of three sentences.
    const first = { level: voiceLevel(talk(5, [[0.6, 1.6]]), RATE), words: words("a small habit helps", 0.3, 2.2) };
    const short = planDub(longer, first, 5);
    expect(short.aligned).toBe(true); expect(short.pieces).toHaveLength(1); near(short.pieces[0]!.at, 0.6);
  });
  test("other words, or no word times, lay the whole recording over the clip's speech at one pace, and say so", () => {
    for (const other of [{ ...recording, words: words("something else entirely was recorded here today", 0, 3.4) }, { ...recording, words: null }]) {
      const plan = planDub(other, clip, 5);
      expect(plan.aligned).toBe(false); expect(plan.pieces).toHaveLength(1);
      near(plan.pieces[0]!.from, 0.1); near(plan.pieces[0]!.to, 3.3); near(plan.pieces[0]!.at, 0.6); near(plan.pieces[0]!.tempo, 3.2 / 2.8, 0.03);
    }
  });
  test("a line too long for the clip is sped up as far as allowed, then its end is cut", () => {
    const long = { level: voiceLevel(talk(9, [[0.1, 8.5]]), RATE), words: null };
    const plan = planDub(long, null, 5), piece = plan.pieces[0]!;
    expect(plan.aligned).toBe(false); near(piece.tempo, PLAIN_TEMPO.max, 0.001);
    expect(piece.at + (piece.to - piece.from) / piece.tempo).toBeLessThanOrEqual(5 - 0.039); expect(piece.to).toBeLessThan(8.5);
  });
  test("a silent recording gives nothing to lay in", () => { expect(planDub({ level: voiceLevel(new Float32Array(RATE), RATE), words: null }, clip, 5).pieces).toEqual([]); });
});

describe("fitVoice", () => {
  test("cuts, paces and places each sentence, brings the voice to an even level and writes two channels at 48 kHz", async () => {
    const dir = mkdtempSync(join(tmpdir(), "voicefit-")), out = join(dir, "fitted.wav"), calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv); const target = argv[argv.length - 1]!;
      if (target === "-") return { code: 0, stdout: "", stderr: "Summary:\n\n  Integrated loudness:\n    I:         -22.5 LUFS\n    Threshold: -32.0 LUFS\n", aborted: false };
      writeFileSync(target, target.endsWith("voicefit-recording.wav") ? wav(talk(4, [[0.1, 1.5], [1.9, 3.3]])) : target.endsWith("voicefit-clip.wav") ? wav(talk(5, [[0.6, 1.6], [2.4, 3.4]])) : "made");
      return { code: 0, stdout: "", stderr: "", aborted: false };
    };
    const heard = async (samples: Float32Array) => samples.length === 4 * RATE ? [...words("a small habit helps", 0.0, 1.9), ...words("start with one step", 1.9, 3.4)] : [...words("a small habit helps", 0.3, 2.2), ...words("start with one step", 2.2, 3.6)];
    const result = await fitVoice({ recording: "/in/clean.m4a", clip: "/in/video.mp4", clipHasSound: true, clipSeconds: 5.0417, out, workDir: dir, ffmpeg: "ffmpeg", run, words: heard });
    expect(result).toEqual({ ok: true, aligned: true, pieces: 2 });
    const filters = calls.filter((c) => c.includes("-af")).map((c) => c[c.indexOf("-af") + 1]!);
    expect(filters[0]).toMatch(/^atrim=start=0\.090:duration=1\.4[34]\d,asetpts=PTS-STARTPTS,afade=t=in:d=0\.006,afade=t=out:st=1\.4[23]\d:d=0\.012,aresample=48000,atempo=1\.3500$/);
    expect(filters[1]).toMatch(/^atrim=start=1\.890:.*atempo=1\.3500$/);
    const mix = calls.find((c) => c.includes("-filter_complex"))!; const graph = mix[mix.indexOf("-filter_complex") + 1]!;
    expect(graph).toMatch(/^\[0\]adelay=5[89]\d:all=1\[a0\];\[1\]adelay=23[89]\d:all=1\[a1\];\[a0\]\[a1\]amix=inputs=2:normalize=0:dropout_transition=0,apad=whole_dur=5\.02,atrim=0:5\.02\[m\]$/);
    // -22.5 LUFS on one channel is -19.5 on two: 3.5 dB up reaches -16.
    const level = calls[calls.length - 1]!; expect(level[level.indexOf("-af") + 1]).toBe("volume=3.50dB,alimiter=limit=0.84:level=false,pan=stereo|c0=c0|c1=c0"); expect(level.join(" ")).toContain("-ar 48000");
    expect(existsSync(out)).toBe(true); expect(readdirSync(dir)).toEqual(["fitted.wav"]);
  });
  test("a recognizer that fails still fits the voice (unaligned), and a failing ffmpeg gives up cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "voicefit-")), out = join(dir, "fitted.wav");
    const run: Runner = async (argv) => { const target = argv[argv.length - 1]!; if (target !== "-") writeFileSync(target, target.endsWith(".wav") && target.includes("voicefit-") && !target.includes("piece") && !target.includes("mixed") ? wav(talk(3, [[0.2, 2.4]])) : "made"); return { code: 0, stdout: "", stderr: "", aborted: false }; };
    expect(await fitVoice({ recording: "/in/clean.wav", clip: "/in/video.mp4", clipHasSound: true, clipSeconds: 5, out, workDir: dir, ffmpeg: "ffmpeg", run, words: async () => { throw new Error("busy"); } })).toEqual({ ok: true, aligned: false, pieces: 1 });
    expect(await fitVoice({ recording: "/in/clean.wav", clip: "/in/video.mp4", clipHasSound: true, clipSeconds: 5, out, workDir: dir, ffmpeg: "ffmpeg", run: async () => ({ code: 1, stdout: "", stderr: "no", aborted: false }) })).toEqual({ ok: false });
  });
});
