// FreeVideo take QA and cut selection rules, Apache-2.0: https://github.com/FlashML-org/FreeVideo @ 7611ebfc9ff2dbeba27a65e042018d60e8ef0ee1.
export interface ClipSeries { luma: number[]; spread?: number[]; diff: number[]; sharpness: number[]; flow?: Array<{ at_s: number; dx: number; dy: number; zoom: number }>; }

export interface TakeQaFinding { code: string; severity: "problem" | "note"; message: string; at_s?: number; }

/** Threshold table (FreeVideo): black luma<26/spread<10 for 0.3s; frozen diff<=0.05 for 1.5s; tail 0.5-1.5s and prior motion>1; flicker edge>=10 and 3x six-neighbour max; cuts>=25, local peak, 3x +/-3 median; expected cut window 0.6s/min diff 12; duration tolerance 1.5s; held still mismatch>12 with aspect delta<=0.03. */
export interface CutPickTake { take: number; score: number; ok?: boolean; }
export interface CutPick { take: number; score: number; all_bad: boolean; flagged: boolean; }
export function pickCut(takes: CutPickTake[]): CutPick | null {
  if (!takes.length) return null;
  const eligible = takes.filter((take) => take.ok !== false);
  const pool = eligible.length ? eligible : takes;
  const best = [...pool].sort((a, b) => b.score - a.score || a.take - b.take)[0]!;
  return { take: best.take, score: best.score, all_bad: eligible.length === 0, flagged: eligible.length === 0 };
}

export interface TakeQaOptions { plannedCuts?: number[]; expectedDuration?: number; }

/** Conservative take triage from the same sampled frames media.check already decodes. */
export function takeQaFindings(series: ClipSeries, fps: number, durationSeconds: number, options: TakeQaOptions = {}): TakeQaFinding[] {
  const findings: TakeQaFinding[] = [];
  const n = Math.min(series.luma.length, series.diff.length, series.sharpness.length);
  if (n === 0) return [{ code: "take_no_frames", severity: "problem", message: "No video frames could be checked." }];
  if (options.expectedDuration !== undefined && Math.abs(durationSeconds - options.expectedDuration) > 1.5) findings.push({ code: "duration_off", severity: "problem", message: "Clip duration differs from the planned duration by more than 1.5 seconds." });
  const blackAt = series.luma.map((v, i) => v < 26 && (series.spread?.[i] ?? 0) < 10);
  pushRuns(findings, blackAt, fps, 0.3, "black_picture", "Sustained near-black picture.");
  const frozenAt = series.diff.map((v, i) => i > 0 && v <= 0.05);
  pushRuns(findings, frozenAt, fps, 1.5, "frozen_picture", "Sustained frozen picture.");
  let tail = 0;
  for (let i = series.diff.length - 1; i > 0 && series.diff[i]! <= 0.05; i--) tail++;
  const earlierMotion = series.diff.slice(0, Math.max(0, series.diff.length - tail)).some((v) => v > 1);
  if (earlierMotion && tail / fps >= 0.5 && tail / fps < 1) findings.push({ code: "still_tail", severity: "note", message: `Picture remains still for the last ${(tail / fps).toFixed(2)} seconds.`, at_s: durationSeconds - tail / fps });
  else if (earlierMotion && tail / fps >= 1 && tail / fps <= 1.5) findings.push({ code: "picture_stops_early", severity: "problem", message: `Picture stops ${(tail / fps).toFixed(2)} seconds before the end.`, at_s: durationSeconds - tail / fps });
  for (const i of [0, series.diff.length - 1]) { const edgeIndex = i === 0 ? 1 : i; const neighbours = i === 0 ? series.diff.slice(2, 8) : series.diff.slice(Math.max(0, i - 6), i); const edge = series.diff[edgeIndex] ?? 0; if (edge >= 10 && edge >= 3 * Math.max(0, ...neighbours)) findings.push({ code: "edge_flicker", severity: "note", message: "The first or last frame changes abruptly; consider trimming it.", at_s: i / fps }); }
  const cuts = detectCuts(series.diff, fps);
  for (const cut of cuts) if (!(options.plannedCuts ?? []).some((time) => Math.abs(time - cut.at_s) <= 0.6)) findings.push({ code: "extra_cut", severity: "note", message: "An unplanned hard cut was detected.", at_s: cut.at_s });
  const used = new Set<number>();
  for (const time of options.plannedCuts ?? []) if (time > 0) { const match = cuts.map((cut, index) => ({ cut, index })).filter(({ cut, index }) => !used.has(index) && Math.abs(time - cut.at_s) <= 0.6 && cut.strength >= 12).sort((a, b) => Math.abs(time - a.cut.at_s) - Math.abs(time - b.cut.at_s))[0]; if (match) used.add(match.index); else findings.push({ code: "missing_cut", severity: "note", message: "A planned hard cut was not detected.", at_s: time }); }
  return findings;
}

export function pushRuns(out: TakeQaFinding[], mask: boolean[], fps: number, duration: number, code: string, message: string): void {
  let start = -1;
  for (let i = 0; i <= mask.length; i++) { if (mask[i] && start < 0) start = i; if ((!mask[i] || i === mask.length) && start >= 0) { if ((i - start) / fps >= duration) out.push({ code, severity: "problem", message, at_s: start / fps }); start = -1; } }
}
export function detectCuts(diff: number[], fps: number): Array<{ at_s: number; strength: number }> {
  const result: Array<{ at_s: number; strength: number }> = [];
  for (let i = 3; i < diff.length - 3; i++) { const value = diff[i]!, around = diff.slice(i - 3, i).concat(diff.slice(i + 1, i + 4)).sort((a,b)=>a-b); const median = around[Math.floor(around.length / 2)]!; if (value >= 25 && value >= diff[i - 1]! && value > diff[i + 1]! && value >= 3 * median) result.push({ at_s: i / fps, strength: value }); }
  return result;
}

function flowPair(a: Uint8Array, b: Uint8Array, w: number, h: number): { dx: number; dy: number; zoom: number } {
  const step = Math.max(1, Math.floor(Math.min(w, h) / 24));
  const points: Array<[number, number]> = [];
  for (let y = 3; y < h - 3; y += step) for (let x = 3; x < w - 3; x += step) points.push([x, y]);
  let sx = 0; let sy = 0; let n = 0; const vectors: Array<[number, number, number, number]> = [];
  for (const [x, y] of points) {
    let best = Infinity; let bx = 0; let by = 0;
    for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) {
      let score = 0; let samples = 0;
      for (let py = -2; py <= 2; py += 2) for (let px = -2; px <= 2; px += 2) { score += Math.abs(a[(y + py) * w + x + px]! - b[(y + dy + py) * w + x + dx + px]!); samples++; }
      score /= samples;
      if (score < best) { best = score; bx = dx; by = dy; }
    }
    if (best < 55) { sx += bx; sy += by; n++; vectors.push([x, y, bx, by]); }
  }
  const dx = n ? sx / n : 0; const dy = n ? sy / n : 0;
  const cx = w / 2; const cy = h / 2;
  const radial = vectors.reduce((sum, [x, y, vx, vy]) => sum + ((x - cx) * (vx - dx) + (y - cy) * (vy - dy)) / Math.max(1, (x - cx) ** 2 + (y - cy) ** 2), 0);
  return { dx, dy, zoom: vectors.length ? radial / vectors.length : 0 };
}

export function seriesFromFrames(frames: Uint8Array[], w: number, h: number, flow = false, fps = 12): ClipSeries {
  const luma: number[] = []; const spread: number[] = []; const diff: number[] = []; const sharpness: number[] = [];
  for (let fi = 0; fi < frames.length; fi++) {
    const frame = frames[fi]!; let sum = 0; let delta = 0; let mean = 0; let sq = 0; let lapSum = 0; let lapSq = 0;
    for (let i = 0; i < frame.length; i++) { const value = frame[i]!; sum += value; if (fi) delta += Math.abs(value - frames[fi - 1]![i]!); }
    mean = sum / frame.length;
    for (let i = 0; i < frame.length; i++) sq += (frame[i]! - mean) ** 2;
    spread.push(Math.sqrt(sq / frame.length));
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x; const lap = frame[i - w]! + frame[i - 1]! + frame[i + 1]! + frame[i + w]! - 4 * frame[i]!;
      lapSum += lap; lapSq += lap * lap;
    }
    const count = Math.max(1, (w - 2) * (h - 2)); const lapMean = lapSum / count;
    luma.push(sum / frame.length); diff.push(fi ? delta / frame.length : 0); sharpness.push(lapSq / count - lapMean * lapMean);
  }
  const result: ClipSeries = { luma, spread, diff, sharpness };
  if (flow) result.flow = frames.map((_, i) => i > 0 && i % 2 === 1 ? flowPair(frames[i - 1]!, frames[i]!, w, h) : null).filter((value): value is { dx: number; dy: number; zoom: number } => value !== null).map((value, i) => ({ at_s: (i * 2 + 1) / fps, ...value }));
  return result;
}
