import { expect, test } from "bun:test";
import { seriesFromFrames, takeQaFindings, pickCut, detectCuts } from "@/media/clipCheck";
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { __resetJobsForTests, waitForJob } from "@/lib/jobs";
import { mediaDeps, registerMediaJobs, resetMediaDepsForTests, setMediaDepsForTests } from "@/media/jobs";
import { __resetRootsForTests, jobsDir, setRoots } from "@/media/paths";
import type { Runner, RunResult } from "@/media/run";
import type { MediaToolbox } from "@/media/tools";

let root: string; let outside: string;
const good: RunResult = { code: 0, stdout: "", stderr: "", aborted: false };
const toolbox: MediaToolbox = { installed: () => true, path: async (tool) => `/fake/bin/${tool}` };
const runner: Runner = async (argv) => argv[0]!.endsWith("ffprobe") ? { ...good, stdout: JSON.stringify({ format: { duration: "1" }, streams: [{ index: 0, codec_type: "audio", codec_name: "aac" }] }) } : good;
beforeEach(() => {
  __resetJobsForTests(); __resetRootsForTests(); root = realpathSync(mkdtempSync(join(tmpdir(), "media-check-"))); outside = realpathSync(mkdtempSync(join(tmpdir(), "media-check-out-")));
  setRoots({ read: [root] }); setMediaDepsForTests({ toolbox, run: runner }); registerMediaJobs();
});
afterEach(() => { __resetJobsForTests(); __resetRootsForTests(); resetMediaDepsForTests(); rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); rmSync(jobsDir(), { recursive: true, force: true }); });
async function submit(path: string): Promise<{ status: number; body: any }> {
  const response = await app.request("/stack/v1/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "media.check", input: { path } }) });
  return { status: response.status, body: await response.json() };
}

const frame = (w: number, h: number, value: (x: number, y: number) => number): Uint8Array => {
  const bytes = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bytes[y * w + x] = value(x, y);
  return bytes;
};

test("clip series reports black, frozen, and sudden-change stretches", () => {
  const w = 16; const h = 16;
  const black = frame(w, h, () => 0);
  const white = frame(w, h, () => 255);
  const result = seriesFromFrames([black, black.slice(), black.slice(), white], w, h);
  expect(result.luma.slice(0, 3)).toEqual([0, 0, 0]);
  expect(result.diff).toEqual([0, 0, 0, 255]);
  expect(result.spread).toEqual([0, 0, 0, 0]);
  const detailedDark = seriesFromFrames([frame(w, h, (x, y) => (x + y) % 2 ? 5 : 35)], w, h);
  expect(detailedDark.spread![0]).toBeGreaterThan(10);
});

test("Laplacian variance separates a blurred patch from noise", () => {
  const w = 32; const h = 32;
  const blurred = frame(w, h, (x, y) => ((x >> 2) + (y >> 2)) % 2 ? 230 : 25);
  const noisy = frame(w, h, (x, y) => (x * 73 + y * 151 + x * y * 19) & 255);
  const result = seriesFromFrames([blurred, noisy], w, h);
  expect(result.sharpness[1]!).toBeGreaterThan(result.sharpness[0]!);
});

test("global flow estimates a three pixel right shift", () => {
  const w = 64; const h = 48;
  const pattern = (x: number, y: number) => ((x * 73 + y * 151 + x * y * 19) & 255);
  const first = frame(w, h, pattern);
  const shifted = frame(w, h, (x, y) => pattern(Math.max(0, x - 3), y));
  const result = seriesFromFrames([first, shifted], w, h, true);
  expect(result.flow).toHaveLength(1);
  expect(result.flow![0]!.dx).toBeCloseTo(3, 0);
});

test("finished-clip QA applies thresholded picture and cut findings with negative fixtures", () => {
  const black = takeQaFindings({ luma: [10, 10, 10, 10], spread: [2, 2, 2, 2], diff: [0, 0, 0, 0], sharpness: [1, 1, 1, 1] }, 2, 2);
  expect(black.map((f) => f.code)).toContain("black_picture");
  const darkDetailed = takeQaFindings({ luma: [10, 10, 10, 10], spread: [11, 11, 11, 11], diff: [0, 0, 0, 0], sharpness: [1, 1, 1, 1] }, 2, 2);
  expect(darkDetailed.map((f) => f.code)).not.toContain("black_picture");
  const frozen = takeQaFindings({ luma: [80, 80, 80, 80], spread: [20, 20, 20, 20], diff: [0, 0, 0, 0], sharpness: [1, 1, 1, 1] }, 2, 3);
  expect(frozen.map((f) => f.code)).toContain("frozen_picture");
  const moving = takeQaFindings({ luma: [80, 80, 80, 80], spread: [20, 20, 20, 20], diff: [0, 1, 2, 3], sharpness: [1, 1, 1, 1] }, 2, 3);
  expect(moving.map((f) => f.code)).not.toContain("frozen_picture");
  const tail = takeQaFindings({ luma: Array(10).fill(80), spread: Array(10).fill(20), diff: [0, 0, 2, 0, 0, 0, 0, 0, 0, 0], sharpness: Array(10).fill(1) }, 10, 1, { expectedDuration: 3 });
  expect(tail.map((f) => f.code)).toContain("still_tail"); expect(tail.map((f) => f.code)).toContain("duration_off");
  const noTail = takeQaFindings({ luma: Array(10).fill(80), spread: Array(10).fill(20), diff: Array(10).fill(2), sharpness: Array(10).fill(1) }, 10, 1);
  expect(noTail.map((f) => f.code)).not.toContain("still_tail");
  const flicker = takeQaFindings({ luma: Array(8).fill(80), spread: Array(8).fill(20), diff: [0, 30, 1, 1, 1, 1, 1, 1], sharpness: Array(8).fill(1) }, 10, 1);
  expect(flicker.map((f) => f.code)).toContain("edge_flicker");
  expect(detectCuts([0, 0, 0, 1, 2, 0, 0, 0, 0], 10)).toEqual([]);
  const spike = [0, 2, 0, 1, 0, 2, 0, 1, 0, 2, 0, 1, 30, 2, 0, 1, 0, 2, 0];
  expect(detectCuts(spike, 10)).toEqual([{ at_s: 1.2, strength: 30 }]);
  const cut = takeQaFindings({ luma: Array(19).fill(80), spread: Array(19).fill(20), diff: spike, sharpness: Array(19).fill(1) }, 10, 2, { plannedCuts: [2] });
  expect(cut.map((f) => f.code)).toContain("extra_cut"); expect(cut.map((f) => f.code)).toContain("missing_cut");
  const matched = takeQaFindings({ luma: Array(19).fill(80), spread: Array(19).fill(20), diff: spike, sharpness: Array(19).fill(1) }, 10, 2, { plannedCuts: [1.7] });
  expect(matched.map((f) => f.code)).not.toContain("missing_cut");
  const missing = takeQaFindings({ luma: Array(19).fill(80), spread: Array(19).fill(20), diff: Array(19).fill(0), sharpness: Array(19).fill(1) }, 10, 2, { plannedCuts: [1] });
  expect(missing.map((f) => f.code)).toContain("missing_cut");
});

test("pickCut chooses the best usable take, lower take on ties, and least-bad when all fail", () => {
  expect(pickCut([{ take: 1, score: 6 }, { take: 2, score: 8 }])).toEqual({ take: 2, score: 8, all_bad: false, flagged: false });
  expect(pickCut([{ take: 4, score: 8 }, { take: 2, score: 8 }])?.take).toBe(2);
  expect(pickCut([{ take: 1, score: 1, ok: false }, { take: 2, score: 4, ok: false }])).toEqual({ take: 2, score: 4, all_bad: true, flagged: true });
});

test("media.check refuses paths outside allowed folders", async () => {
  const secret = join(outside, "audio.m4a"); writeFileSync(secret, "x");
  const result = await submit(secret);
  expect(result.status).toBe(422); expect(result.body.code).toBe("path_outside_roots");
});

test("media.check refuses an audio only file with a plain next step", async () => {
  const file = join(root, "audio.m4a"); writeFileSync(file, "x");
  const { status, body } = await submit(file);
  expect(status).toBe(202);
  const job = await waitForJob(body.job.id, 5000);
  expect(job).toMatchObject({ state: "failed", result: { failure: { code: "bad_input", message: "This file has no video track to check. Choose a video file and try again." } } });
});
