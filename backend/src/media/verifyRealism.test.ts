import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnRunner } from "./run";
import { verifyFile, type VerifyDeps, type VerifyInput } from "./verify";
import { lengthSpread, levelStepDb, matchCuts, motionPerShot, parseSceneCuts, parseTruePeak, shiftBetween } from "./verifyRealism";

describe("verify realism: pure measurements", () => {
  test("true peak is read from the ebur128 summary", () => {
    expect(parseTruePeak("  True peak:\n    Peak:       -1.4 dBFS\n")).toBe(-1.4);
    expect(parseTruePeak("nothing")).toBeNull();
  });
  test("scene cut times are read from select/metadata output", () => {
    expect(parseSceneCuts("frame:3 pts:75 pts_time:3.125\nlavfi.scene_score=0.9\nframe:7 pts:170 pts_time:7.083")).toEqual([3.125, 7.083]);
  });
  test("planned cuts match the nearest detected cut inside the tolerance; a blend leaves its cut unmatched", () => {
    const r = matchCuts([2, 5, 9], [2.1, 9.4], 0.3);
    expect(r.matched).toEqual([{ planned: 2, found: 2.1 }]);
    expect(r.missed).toEqual([5, 9]);
    expect(r.extra).toEqual([9.4]);
  });
  test("length spread is the standard deviation over the mean; equal shots score zero", () => {
    expect(lengthSpread([3, 3, 3, 3]).spread).toBe(0);
    const s = lengthSpread([2, 4, 3, 7]);
    expect(s.shortest).toBe(2); expect(s.longest).toBe(7); expect(s.average).toBe(4); expect(s.spread).toBeGreaterThan(0.4);
  });
  test("level step: loudness difference in the 200 ms either side of a cut", () => {
    const rate = 1000; const samples = new Float32Array(2000);
    for (let i = 0; i < 1000; i++) samples[i] = 0.05 * Math.sin(i); for (let i = 1000; i < 2000; i++) samples[i] = 0.5 * Math.sin(i);
    expect(levelStepDb(samples, rate, 1.0, 0.2)).toBeGreaterThan(18);
    expect(levelStepDb(samples, rate, 0.5, 0.2)).toBeLessThan(1);
  });
  test("shift between two frames finds a one-pixel move and none on equal frames", () => {
    const w = 16, h = 9; const a = new Uint8Array(w * h); for (let i = 0; i < a.length; i++) a[i] = (i * 37) % 251;
    expect(shiftBetween(a, a, w, h, 3).dist).toBe(0);
    const b = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b[y * w + x] = a[y * w + Math.min(w - 1, x + 1)]!;
    expect(shiftBetween(a, b, w, h, 3).dist).toBeGreaterThanOrEqual(1);
  });
  test("motion per shot averages the shift over that shot's frames", () => {
    const w = 16, h = 9; const f = (k: number) => { const a = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[y * w + x] = ((x + k) * 53 + y * 17) % 251; return a; };
    const frames = [f(0), f(0), f(0), f(0), f(1), f(3), f(4), f(7)];
    const m = motionPerShot(frames, w, h, 1, [{ start: 0, end: 4 }, { start: 4, end: 8 }]);
    expect(m[0]!).toBeLessThan(0.1); expect(m[1]!).toBeGreaterThan(0.8);
  });
});

const dir = "/usr/local/maipai-home/stack/data/engines/ffmpeg/v8.1.3-1";
const have = existsSync(join(dir, "ffmpeg"));
const real = have ? test : test.skip;
const ffmpeg = join(dir, "ffmpeg"), ffprobe = join(dir, "ffprobe");
const deps = (): VerifyDeps => ({ run: spawnRunner, ffmpeg, ffprobe, listen: null, signal: new AbortController().signal });
async function ff(args: string[]) { const r = await spawnRunner([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", ...args]); if (r.code !== 0) throw new Error(`ffmpeg failed: ${args.join(" ")}\n${r.stderr}`); }
const check = (res: Awaited<ReturnType<typeof verifyFile>>, name: string) => res.checks.filter((c) => c.check === name);

/** Three shots of 3, 5 and 2 seconds: still textured picture, a speech-like tone that stops between lines over a bed (or none). */
async function film(work: string, o: { name: string; lengths?: number[]; bed?: boolean; shaky?: boolean; fadeSecond?: boolean; loudSecond?: number; blend?: boolean }) {
  const lengths = o.lengths ?? [3, 5, 2]; const out = join(work, `${o.name}.mp4`); const parts: string[] = [];
  for (let i = 0; i < lengths.length; i++) {
    const p = join(work, `${o.name}-${i}.mp4`); const len = lengths[i]!;
    const k = [11 + 5 * i, 9 + 3 * i, 23 + 7 * i]; const source = `color=c=gray:s=480x270:r=24:d=${len + 1},geq=lum='128+60*sin(X/${k[0]})*cos(Y/${k[1]})+40*sin((X+Y)/${k[2]})':cb='128+50*sin(Y/${30 + 9 * i})':cr='128+50*sin(X/${25 + 11 * i})'`;
    const crop = o.shaky && i === 1 ? "crop=w=420:h=236:x='30+14*sin(t*11)':y='17+9*sin(t*8)',scale=480:270" : "crop=420:236:30:17,scale=480:270";
    const fade = o.fadeSecond && i === 0 ? `,fade=t=out:st=${len - 1}:d=1` : o.fadeSecond && i === 1 ? `,fade=t=in:st=0:d=1` : "";
    const level = i === 1 && o.loudSecond ? o.loudSecond : 0.2;
    const aexpr = `${level}*sin(2*PI*${220 + 70 * i}*t)*(0.6+0.4*sin(2*PI*${2.3 + 1.7 * i}*t+${i}))`;
    const bed = o.bed ? `+0.02*sin(2*PI*90*t)+0.01*sin(2*PI*1300*t)` : "";
    await ff(["-f", "lavfi", "-i", source, "-f", "lavfi", "-i", `aevalsrc='${aexpr}${bed}':s=16000:d=${len + 1}`, "-vf", `${crop}${fade},format=yuv420p`, "-t", String(len), "-shortest", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", p]);
    parts.push(p);
  }
  const list = join(work, `${o.name}.txt`); await Bun.write(list, parts.map((p) => `file '${p}'`).join("\n"));
  await ff(["-f", "concat", "-safe", "0", "-i", list, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", out]);
  return { path: out, lengths };
}
const planShots = (lengths: number[], extra: Record<string, unknown> = {}) => { let at = 0; return lengths.map((l, i) => { const s = { id: `s${i + 1}`, start_s: at, end_s: at + l, kind: "held_still", ...extra }; at += l; return s; }); };

real("realism: a clean film passes every declared check", async () => {
  const work = mkdtempSync(join(tmpdir(), "realism-")); try {
    const f = await film(work, { name: "clean", bed: true });
    const input = { path: f.path, expect: { shots: planShots(f.lengths, { sound: true, camera: "still" }), realism: { loudness: { target_lufs: -23, tolerance_lu: 12 }, true_peak_max_db: -0.5, no_digital_silence: true, cut_level_step_db: 8, cuts: { tolerance_s: 0.3 }, rhythm: { min_spread: 0.15 } } } } as unknown as VerifyInput;
    const res = await verifyFile(input, deps());
    const bad = res.checks.filter((c) => c.status === "fail");
    expect(bad).toEqual([]);
    expect(check(res, "sound.true_peak")[0]?.status).toBe("pass");
    expect(check(res, "picture.cut_times").length).toBeGreaterThan(0);
    expect(check(res, "rhythm.lengths")[0]?.status).toBe("info");
    expect(String(check(res, "rhythm.lengths")[0]?.message)).not.toMatch(/same length/i);
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 180_000);

real("realism: muting the bed is caught as a digital-silence gap", async () => {
  const work = mkdtempSync(join(tmpdir(), "realism-")); try {
    const f = await film(work, { name: "mute" });
    await ff(["-i", f.path, "-af", "volume=enable='between(t,3.2,4.6)':volume=0", "-c:v", "copy", join(work, "muted.mp4")]);
    const res = await verifyFile({ path: join(work, "muted.mp4"), expect: { shots: planShots(f.lengths), realism: { no_digital_silence: true } } } as unknown as VerifyInput, deps());
    const hit = check(res, "sound.digital_silence").filter((c) => c.status === "fail");
    expect(hit.length).toBe(1); expect(hit[0]!.at_s).toBeGreaterThan(3); expect(hit[0]!.at_s).toBeLessThan(3.6);
    expect(res.verdict).toBe("fail");
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 180_000);

real("realism: a loud second shot is a level step at the cut", async () => {
  const work = mkdtempSync(join(tmpdir(), "realism-")); try {
    const f = await film(work, { name: "step", loudSecond: 0.9 });
    const res = await verifyFile({ path: f.path, expect: { shots: planShots(f.lengths), realism: { cut_level_step_db: 8 } } } as unknown as VerifyInput, deps());
    const hit = check(res, "sound.cut_step").filter((c) => c.status === "fail");
    expect(hit.length).toBeGreaterThanOrEqual(1); expect(hit[0]!.at_s).toBeCloseTo(3, 0);
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 180_000);

real("realism: equal shot lengths read as a rhythm note and never fail the film", async () => {
  const work = mkdtempSync(join(tmpdir(), "realism-")); try {
    const f = await film(work, { name: "equal", lengths: [3, 3, 3] });
    const res = await verifyFile({ path: f.path, expect: { shots: planShots(f.lengths), realism: { rhythm: { min_spread: 0.15 } } } } as unknown as VerifyInput, deps());
    const line = check(res, "rhythm.lengths")[0]!;
    expect(line.status).toBe("info"); expect(String(line.message)).toMatch(/same length/i);
    expect(res.checks.some((c) => c.status === "fail")).toBe(false);
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 180_000);

real("realism: a fade inside a security clip means the planned cut is not a cut", async () => {
  const work = mkdtempSync(join(tmpdir(), "realism-")); try {
    const f = await film(work, { name: "fade", fadeSecond: true });
    const res = await verifyFile({ path: f.path, expect: { shots: planShots(f.lengths), realism: { cuts: { tolerance_s: 0.3 } } } } as unknown as VerifyInput, deps());
    const miss = check(res, "picture.cut_times").filter((c) => c.status === "fail");
    expect(miss.length).toBeGreaterThanOrEqual(1);
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 180_000);

real("realism: a handheld shake in a shot declared still is caught; a still shot passes", async () => {
  const work = mkdtempSync(join(tmpdir(), "realism-")); try {
    const shaky = await film(work, { name: "shaky", shaky: true });
    const bad = await verifyFile({ path: shaky.path, expect: { shots: planShots(shaky.lengths, { camera: "still" }), realism: {} } } as unknown as VerifyInput, deps());
    expect(check(bad, "picture.motion").filter((c) => c.status === "fail").map((c) => c.shot_id)).toEqual(["s2"]);
    const steady = await film(work, { name: "steady" });
    const good = await verifyFile({ path: steady.path, expect: { shots: planShots(steady.lengths, { camera: "still" }), realism: {} } } as unknown as VerifyInput, deps());
    expect(check(good, "picture.motion").every((c) => c.status === "pass")).toBe(true);
    const hand = await verifyFile({ path: steady.path, expect: { shots: planShots(steady.lengths, { camera: "handheld" }), realism: {} } } as unknown as VerifyInput, deps());
    expect(check(hand, "picture.motion").every((c) => c.status === "fail")).toBe(true);
  } finally { rmSync(work, { recursive: true, force: true }); }
}, 180_000);
