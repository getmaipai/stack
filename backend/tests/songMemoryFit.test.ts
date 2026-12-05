// R12f: a song steps down (shorter) instead of failing when memory is short. The table of measured peaks lives in the pack (yue2cpp.ts).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly } from "@/lib/governor";
import { __resetJobsForTests } from "@/lib/jobs";
import { dataDir } from "@/lib/paths";
import { fitSeconds, nextShorterSeconds, SONG_STEP_DOWN_SECONDS } from "@/music/memoryFit";
import { musicGen, type MusicGenDeps, type WorkerHandle, type WorkerReply, type WorkerRequest } from "@/music/musicGen";
import { YUE2CPP_MEMORY_TABLE } from "@/packs/yue2-3b-q8-gguf/yue2cpp";

const GB = 1_000_000_000;
const table = { 30: { peakBytes: 8 * GB }, 60: { peakBytes: 10 * GB }, 90: { peakBytes: 13 * GB }, 180: { peakBytes: 20 * GB } };

test("the step-down ladder runs from the longest rung to the shortest, and nothing is below it", () => {
  expect(SONG_STEP_DOWN_SECONDS).toEqual([180, 90, 60, 30]);
  expect(nextShorterSeconds(180)).toBe(90);
  expect(nextShorterSeconds(120)).toBe(90);
  expect(nextShorterSeconds(61)).toBe(60);
  expect(nextShorterSeconds(45)).toBe(30);
  expect(nextShorterSeconds(30)).toBeNull();
  expect(nextShorterSeconds(12)).toBeNull();
});

test("a song that fits keeps its length; one that does not steps down to the longest length that fits", () => {
  expect(fitSeconds(180, 25 * GB, table)).toEqual({ seconds: 180, steppedDown: false });
  expect(fitSeconds(180, 14 * GB, table)).toEqual({ seconds: 90, steppedDown: true });
  expect(fitSeconds(150, 11 * GB, table)).toEqual({ seconds: 60, steppedDown: true });
  expect(fitSeconds(100, 9 * GB, table)).toEqual({ seconds: 30, steppedDown: true });
});

test("a song is never refused by the fit: with too little for even the shortest rung it asks for the shortest", () => {
  expect(fitSeconds(180, 1 * GB, table)).toEqual({ seconds: 30, steppedDown: true });
  expect(fitSeconds(20, 1 * GB, table)).toEqual({ seconds: 20, steppedDown: false });
});

test("a length with no measurement yet is trusted (the admission already covered the worst case)", () => {
  const empty = { 30: { peakBytes: null }, 60: { peakBytes: null }, 90: { peakBytes: null }, 180: { peakBytes: null } };
  expect(fitSeconds(180, 1 * GB, empty)).toEqual({ seconds: 180, steppedDown: false });
  expect(fitSeconds(180, 1 * GB, YUE2CPP_MEMORY_TABLE).seconds).toBeGreaterThan(0);
});

// ---- the OOM step-down in the service ----
const requests: WorkerRequest[] = [];
let spawned = 0;
function scripted(script: (request: WorkerRequest) => WorkerReply): MusicGenDeps {
  return {
    supported: () => true, ensureEnvironment: async () => {}, installed: () => true, runtime: () => ({ ckptDir: "/models/music", ffmpeg: "/bin/ffmpeg" }),
    spawn: async (): Promise<WorkerHandle> => {
      spawned += 1;
      const exited = new Promise<number>(() => {});
      return { exited, kill: () => {}, send: async (request) => { requests.push(request); const reply = script(request); if (reply.ok) (await import("node:fs")).writeFileSync(request.output, "x"); return reply; } };
    },
  };
}
beforeEach(() => { requests.length = 0; spawned = 0; musicGen.useDeps(null); __resetJobsForTests(); __resetGovernorForTests(); __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GB, freeMemoryBytes: 90 * GB, tier: "p128" }); });
afterEach(() => { musicGen.useDeps(null); __resetJobsForTests(); __resetGovernorForTests(); rmSync(join(dataDir, "tmp", "music-fit"), { recursive: true, force: true }); });
const input = (duration_s: number, task = "text2music") => ({ fields: { task, caption: "x", lyrics: "[Verse]\nhi", duration_s } as WorkerRequest, outputDir: join(dataDir, "tmp", "music-fit", String(duration_s)) });
const oom = (request: WorkerRequest): WorkerReply => ({ id: request.id, ok: false, code: "out_of_memory", error: "oom" });

test("an out-of-memory worker is retried once per rung on a fresh process, shorter each time, and the result says so", async () => {
  musicGen.useDeps(scripted((request) => (request.duration_s ?? 0) > 60 ? oom(request) : { id: request.id, ok: true, duration_s: request.duration_s, seed: 1, task: request.task, lrc: null, ms: 1 }));
  const result = await musicGen.run(input(180), { jobId: "j1" });
  expect(requests.map((request) => request.duration_s)).toEqual([180, 90, 60]);
  expect(spawned).toBe(3);
  expect(result).toMatchObject({ duration_s: 60, steppedDownFrom: 180 });
});

test("at the shortest rung an out-of-memory worker still fails with its code", async () => {
  musicGen.useDeps(scripted(oom));
  const error = await musicGen.run(input(30), { jobId: "j2" }).catch((caught) => caught);
  expect(error).toMatchObject({ code: "out_of_memory" });
  expect(requests).toHaveLength(1);
});

test("an edit or extend never steps down: it keeps its own length", async () => {
  musicGen.useDeps(scripted(oom));
  const error = await musicGen.run(input(120, "extend"), { jobId: "j3" }).catch((caught) => caught);
  expect(error).toMatchObject({ code: "out_of_memory" });
  expect(requests).toHaveLength(1);
});
