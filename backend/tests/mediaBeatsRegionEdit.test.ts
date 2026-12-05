import { expect, test } from "bun:test";
import { onsetTimesFromEnvelope } from "@/media/beats";
import { EDIT_OPS, EditOp, editInputProblem } from "@/media/editOps";
import { regionEditArgs, regionEditFilterGraph, regionEditOps } from "@/media/regionEdit";
import type { ProbeResult } from "@/media/probe";

test("fixed-window energy envelope estimates isolated audio onsets", () => {
  const sampleRate = 1000, samples = new Float32Array(sampleRate * 2);
  for (const at of [0.2, 0.7, 1.2, 1.7]) for (let i = at * sampleRate; i < at * sampleRate + 12; i++) samples[i] = 0.9;
  expect(onsetTimesFromEnvelope(samples, sampleRate)).toEqual([0.205, 0.705, 1.205, 1.705]);
  expect(onsetTimesFromEnvelope(new Float32Array(0), sampleRate)).toEqual([]);
});

const probe = { has_video: true, has_audio: true, duration_s: 10, width: 640, height: 360, streams: [] } as unknown as ProbeResult;
test("region edits validate fractional bounds and build a time-limited filter graph", () => {
  const op = regionEditOps({ x: 0.25, y: 0.2, w: 0.5, h: 0.4, from_s: 1, to_s: 3 }, "blur");
  expect(EDIT_OPS).toContain("region_edit");
  expect(EditOp.safeParse(op).success).toBe(true);
  expect(editInputProblem({ inputs: ["/clip.mp4"], ops: [op], output: { name: "out.mp4" } })).toBeNull();
  const graph = regionEditFilterGraph({ path: "/clip.mp4", probe }, op);
  expect(graph).toContain("crop=320:144:160:72,gblur=sigma=12");
  expect(graph).toContain("enable='between(t\\,1\\,3)'");
  expect(regionEditArgs("ffmpeg", { path: "/clip.mp4", probe }, "/out.mp4", op)).toContain("-filter_complex");
  expect(EditOp.safeParse({ ...op, x: 0.8 }).success).toBe(false);
  expect(EditOp.safeParse({ ...op, to_s: 1 }).success).toBe(false);
});
