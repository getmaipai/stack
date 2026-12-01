// FILM-CRAFT item 8 (B3.2): the realism measurements of the finished-file checker (media.verify). Everything here runs only for what the caller
// declares in `expect.realism` (Home sends what the film's type profile declares), so nothing nags about taste. Loudness, true peak, digital silence,
// the level step at each cut, cut times against the plan, camera motion per shot and the spread of shot lengths. A rhythm line is information only.
import { z } from "zod";
import { join } from "node:path";
import { decodeWave } from "@/speech/audio";
import type { Runner } from "./run";
import type { CheckStatus, VerifyCheck } from "./verify";

export const RealismSpec = z.object({
  /** Integrated loudness (LUFS) the type should land near, and how far off still counts. */
  loudness: z.object({ target_lufs: z.number().min(-60).max(0), tolerance_lu: z.number().min(0.5).max(30).default(6) }).strict().optional(),
  /** Highest true peak (dBFS) allowed. */
  true_peak_max_db: z.number().min(-20).max(3).optional(),
  /** Stretches of digital zero (a muted bed) are faults. */
  no_digital_silence: z.boolean().optional(),
  /** Largest loudness jump (dB, 200 ms either side) allowed at a cut. */
  cut_level_step_db: z.number().min(1).max(60).optional(),
  /** Planned cuts must be found as hard cuts in the picture within this many seconds. */
  cuts: z.object({ tolerance_s: z.number().min(0.05).max(2).default(0.3) }).strict().optional(),
  /** Shot lengths should vary at least this much (standard deviation over mean). Reported as information, never a failure. */
  rhythm: z.object({ min_spread: z.number().min(0).max(2) }).strict().optional(),
}).strict();
export type RealismSpec = z.infer<typeof RealismSpec>;
/** Camera motion a shot declares: still (a locked camera), handheld (must sway), any (not checked). */
export const CameraKind = z.enum(["still", "handheld", "any"]);

/** The numbers this checker alone uses. Motion is the mean best-fit shift between frames at 8 per second, in pixels of a 96 px wide picture; measured on textured test pictures (a locked frame reads 0, a 1 percent sway about 1). */
export const REALISM = {
  silenceDb: -80, silenceSeconds: 0.25,
  stepWindowS: 0.2,
  sceneThreshold: 0.25,
  motionFps: 8, motionW: 96, motionH: 54, motionSearch: 4,
  stillMax: 0.35, handheldMin: 0.6,
} as const;

export function parseTruePeak(stderr: string): number | null {
  const at = stderr.lastIndexOf("True peak");
  if (at < 0) return null;
  const m = /Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(stderr.slice(at));
  return m ? (m[1] === "-inf" ? -120 : Number(m[1])) : null;
}
export function parseSceneCuts(text: string): number[] { return [...text.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])); }
export function matchCuts(planned: number[], found: number[], tol: number): { matched: Array<{ planned: number; found: number }>; missed: number[]; extra: number[] } {
  const used = new Set<number>(); const matched: Array<{ planned: number; found: number }> = []; const missed: number[] = [];
  for (const p of planned) {
    let best = -1;
    found.forEach((f, i) => { if (!used.has(i) && Math.abs(f - p) <= tol && (best < 0 || Math.abs(f - p) < Math.abs(found[best]! - p))) best = i; });
    if (best >= 0) { used.add(best); matched.push({ planned: p, found: found[best]! }); } else missed.push(p);
  }
  return { matched, missed, extra: found.filter((_, i) => !used.has(i)) };
}
export function lengthSpread(lengths: number[]): { average: number; shortest: number; longest: number; spread: number } {
  const n = lengths.length; const average = lengths.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const variance = lengths.reduce((a, b) => a + (b - average) ** 2, 0) / Math.max(1, n);
  return { average: Math.round(average * 100) / 100, shortest: Math.min(...lengths), longest: Math.max(...lengths), spread: average > 0 ? Math.round(Math.sqrt(variance) / average * 1000) / 1000 : 0 };
}
const rmsDb = (a: Float32Array): number => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]! * a[i]!; const r = Math.sqrt(s / Math.max(1, a.length)); return 20 * Math.log10(Math.max(r, 1e-6)); };
/** Absolute loudness difference (dB) between the `win` seconds before and after `at`. */
export function levelStepDb(samples: Float32Array, rate: number, at: number, win: number): number {
  const i = Math.round(at * rate), n = Math.round(win * rate);
  const before = samples.subarray(Math.max(0, i - n), i), after = samples.subarray(i, Math.min(samples.length, i + n));
  if (!before.length || !after.length) return 0;
  return Math.abs(rmsDb(after) - rmsDb(before));
}
/** The whole-picture shift (within +-max px) that best lines `b` up with `a`; `dist` is its length. Zero wins ties. */
export function shiftBetween(a: Uint8Array, b: Uint8Array, w: number, h: number, max: number): { dx: number; dy: number; dist: number } {
  let best = { dx: 0, dy: 0, dist: 0 }; let bestSad = Infinity;
  const order: Array<[number, number]> = [[0, 0]]; for (let dy = -max; dy <= max; dy++) for (let dx = -max; dx <= max; dx++) if (dx || dy) order.push([dx, dy]);
  for (const [dx, dy] of order) {
    let sad = 0, count = 0;
    for (let y = Math.max(0, -dy); y < Math.min(h, h - dy); y++) for (let x = Math.max(0, -dx); x < Math.min(w, w - dx); x++) { sad += Math.abs(a[y * w + x]! - b[(y + dy) * w + (x + dx)]!); count++; }
    const mean = sad / Math.max(1, count);
    if (mean < bestSad - 1e-9) { bestSad = mean; best = { dx, dy, dist: Math.hypot(dx, dy) }; }
  }
  return best;
}
/** Mean frame-to-frame shift per window (seconds), using only pairs inside the window. NaN when a window holds fewer than two frames. */
export function motionPerShot(frames: Uint8Array[], w: number, h: number, fps: number, windows: Array<{ start: number; end: number }>): number[] {
  return windows.map((win) => {
    const from = Math.max(0, Math.ceil(win.start * fps - 1e-6)), to = Math.min(frames.length, Math.floor(win.end * fps + 1e-6));
    let sum = 0, n = 0;
    for (let i = from + 1; i < to; i++) { sum += shiftBetween(frames[i - 1]!, frames[i]!, w, h, REALISM.motionSearch).dist; n++; }
    return n ? sum / n : Number.NaN;
  });
}

export interface RealismShot { id: string; start_s: number; end_s: number; camera?: z.infer<typeof CameraKind>; join?: "cut" | "blend" }
export interface RealismCtx {
  path: string; duration: number; hasVideo: boolean; hasAudio: boolean; shots: RealismShot[]; spec: RealismSpec;
  run: Runner; ffmpeg: string; signal: AbortSignal; work: string;
  add: (c: VerifyCheck) => void; incomplete: string[]; tick: (percent: number, status: string) => void;
}
const r1 = (s: number): string => `${Math.round(s * 10) / 10}s`;
const dp = (n: number, d = 1): number => Math.round(n * 10 ** d) / 10 ** d;
async function ff(ctx: RealismCtx, argv: string[]): Promise<{ code: number | null; stderr: string; stdout: string }> {
  const r = await ctx.run([ctx.ffmpeg, "-hide_banner", "-nostdin", "-nostats", "-v", "info", ...argv], { signal: ctx.signal, collectStdout: true });
  if (r.aborted || ctx.signal.aborted) throw new Error("Cancelled.");
  return r;
}
function silenceStretches(stderr: string, duration: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = []; let open: number | null = null;
  for (const m of stderr.matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
    if (m[1] === "start") open = Math.max(0, Number(m[2])); else if (open !== null) { out.push({ start: open, end: Number(m[2]) }); open = null; }
  }
  if (open !== null) out.push({ start: open, end: duration });
  return out;
}

/** Runs every measurement the spec asks for. Never throws on a failed tool: the check is skipped and the verdict becomes incomplete. */
export async function realismChecks(ctx: RealismCtx): Promise<void> {
  const { spec, shots, add } = ctx;
  const cutsAt = shots.slice(1).filter((s) => (s.join ?? "cut") === "cut").map((s) => s.start_s);

  // Sound: loudness, true peak, digital silence in one pass.
  const wantSound = spec.loudness || spec.true_peak_max_db !== undefined || spec.no_digital_silence;
  if (wantSound && ctx.hasAudio && ctx.duration > 0) {
    ctx.tick(60, "measuring loudness, peak and digital silence");
    const r = await ff(ctx, ["-i", ctx.path, "-map", "0:a:0", "-vn", "-af", `silencedetect=n=${REALISM.silenceDb}dB:d=${REALISM.silenceSeconds},ebur128=peak=true:framelog=quiet`, "-f", "null", "-"]);
    if (r.code !== 0) { ctx.incomplete.push("The loudness and peak checks could not run."); add({ check: "sound.realism", status: "skipped", message: "The sound could not be measured for loudness and peak." }); }
    else {
      const loud = /I:\s*(-?[\d.]+)\s*LUFS/.exec(r.stderr.slice(Math.max(0, r.stderr.lastIndexOf("Integrated loudness"))));
      const lufs = loud ? Number(loud[1]) : null; const peak = parseTruePeak(r.stderr);
      if (spec.loudness) {
        const off = lufs === null ? null : lufs - spec.loudness.target_lufs; const bad = off === null || Math.abs(off) > spec.loudness.tolerance_lu;
        add({ check: "sound.loudness_target", status: bad ? "fail" : "pass", ...(lufs === null ? {} : { value: lufs }), message: lufs === null ? "Overall loudness could not be measured." : bad ? `The film is ${dp(Math.abs(off!))} dB ${off! > 0 ? "louder" : "quieter"} than this kind of film usually is (${lufs} LUFS).` : `The loudness (${lufs} LUFS) suits this kind of film.` });
      }
      if (spec.true_peak_max_db !== undefined) {
        const bad = peak !== null && peak > spec.true_peak_max_db;
        add({ check: "sound.true_peak", status: peak === null ? "skipped" : bad ? "fail" : "pass", ...(peak === null ? {} : { value: peak }), message: peak === null ? "The peak level could not be measured." : bad ? `The sound peaks at ${peak} dBFS, above the ${spec.true_peak_max_db} dBFS limit, so it can clip.` : `The sound peaks at ${peak} dBFS, within the limit.` });
      }
      if (spec.no_digital_silence) {
        const stretches = silenceStretches(r.stderr, ctx.duration).filter((s) => s.end - s.start >= REALISM.silenceSeconds && s.start > 0.05);
        if (!stretches.length) add({ check: "sound.digital_silence", status: "pass", message: "The sound never drops to digital silence." });
        for (const s of stretches) add({ check: "sound.digital_silence", status: "fail", at_s: s.start, end_s: s.end, value: dp(s.end - s.start, 2), message: `The sound is dead silent from ${r1(s.start)} to ${r1(s.end)}; a room is never that quiet.` });
      }
    }
  }

  // Sound: the level step at each cut.
  if (spec.cut_level_step_db !== undefined && ctx.hasAudio && cutsAt.length) {
    ctx.tick(68, "checking the sound level at each cut");
    const wav = join(ctx.work, "realism-steps.wav");
    const r = await ctx.run([ctx.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y", "-i", ctx.path, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], { signal: ctx.signal });
    if (r.code !== 0) { ctx.incomplete.push("The level-at-cut check could not run."); add({ check: "sound.cut_step", status: "skipped", message: "The sound could not be read to compare levels at the cuts." }); }
    else {
      const samples = decodeWave(new Uint8Array(await Bun.file(wav).arrayBuffer())).samples; let jumps = 0;
      for (const at of cutsAt) {
        const step = levelStepDb(samples, 16000, at, REALISM.stepWindowS);
        if (step > spec.cut_level_step_db) { jumps++; add({ check: "sound.cut_step", status: "fail", at_s: at, value: dp(step), message: `The sound level jumps ${dp(step)} dB at the cut at ${r1(at)}.` }); }
      }
      if (!jumps) add({ check: "sound.cut_step", status: "pass", message: "The sound level stays even across the cuts." });
    }
  }

  // Picture: cut times against the plan.
  if (spec.cuts && ctx.hasVideo && cutsAt.length) {
    ctx.tick(74, "finding the cuts in the picture");
    const r = await ff(ctx, ["-i", ctx.path, "-an", "-vf", `fps=12,scale=160:-2,select='gt(scene,${REALISM.sceneThreshold})',metadata=print:file=-`, "-f", "null", "-"]);
    if (r.code !== 0) { ctx.incomplete.push("The cut check could not run."); add({ check: "picture.cut_times", status: "skipped", message: "The picture could not be read to find the cuts." }); }
    else {
      const found = parseSceneCuts(r.stdout); const m = matchCuts(cutsAt, found, spec.cuts.tolerance_s);
      if (!m.missed.length) add({ check: "picture.cut_times", status: "pass", value: m.matched.length, message: `All ${m.matched.length} planned cuts are hard cuts, where the plan put them.` });
      for (const t of m.missed) add({ check: "picture.cut_times", status: "fail", at_s: t, message: `The plan has a hard cut at ${r1(t)} but the picture blends or holds there.` });
    }
  }

  // Picture: the spread of shot lengths. Information only.
  if (spec.rhythm && shots.length >= 3) {
    const lengths = shots.map((s) => s.end_s - s.start_s); const s = lengthSpread(lengths);
    const even = s.spread < spec.rhythm.min_spread;
    add({ check: "rhythm.lengths", status: "info", value: s.spread, message: even ? `Every shot is about the same length (${dp(s.shortest)} to ${dp(s.longest)} seconds), which can feel mechanical.` : `Shot lengths run ${dp(s.shortest)} to ${dp(s.longest)} seconds, averaging ${dp(s.average)}.` });
  }

  // Picture: camera motion per shot, for shots that declare it.
  const declared = shots.filter((s) => s.camera && s.camera !== "any");
  if (declared.length && ctx.hasVideo) {
    ctx.tick(82, "measuring camera motion");
    const raw = join(ctx.work, "realism-motion.gray");
    const { motionFps: fps, motionW: w, motionH: h } = REALISM;
    const r = await ctx.run([ctx.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y", "-i", ctx.path, "-an", "-vf", `fps=${fps},scale=${w}:${h}:flags=area,format=gray`, "-f", "rawvideo", raw], { signal: ctx.signal });
    if (r.code !== 0) { ctx.incomplete.push("The camera motion check could not run."); add({ check: "picture.motion", status: "skipped", message: "The picture could not be read to measure camera motion." }); }
    else {
      const bytes = new Uint8Array(await Bun.file(raw).arrayBuffer()); const size = w * h; const frames: Uint8Array[] = [];
      for (let i = 0; i + size <= bytes.length; i += size) frames.push(bytes.subarray(i, i + size));
      const motion = motionPerShot(frames, w, h, fps, declared.map((s) => ({ start: s.start_s + 0.15, end: s.end_s - 0.15 })));
      declared.forEach((s, i) => {
        const m = motion[i]!; if (Number.isNaN(m)) { add({ check: "picture.motion", status: "skipped", shot_id: s.id, message: `Shot ${s.id} is too short to measure camera motion.` }); return; }
        const status: CheckStatus = s.camera === "still" ? (m <= REALISM.stillMax ? "pass" : "fail") : (m >= REALISM.handheldMin ? "pass" : "fail");
        add({ check: "picture.motion", status, shot_id: s.id, at_s: s.start_s, end_s: s.end_s, value: dp(m, 2), message: status === "pass" ? `Shot ${s.id} moves the way this camera should.` : s.camera === "still" ? `Shot ${s.id} sways or drifts, but this camera should hold still.` : `Shot ${s.id} is locked still, but this camera should be held by hand.` });
      });
    }
  }
}
