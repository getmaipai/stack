// R12d: resume_from. yue-synth keeps no checkpoint, so the smallest honest resume is: the Stack keeps an unfinished new song's request in memory only
// (never on disk), and `resume_from: <job>` makes the song again from it with the same seed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "@/app";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly } from "@/lib/governor";
import { __resetJobsForTests } from "@/lib/jobs";
import { dataDir } from "@/lib/paths";
import { registerMusicJobs } from "@/music/jobs";
import { __resetMusicProvenanceForTests } from "@/music/provenance";
import { musicGen, type MusicGenDeps, type WorkerHandle, type WorkerReply, type WorkerRequest } from "@/music/musicGen";

const GB = 1_000_000_000;
const requests: WorkerRequest[] = [];
let failNext = false;
function deps(): MusicGenDeps {
  return {
    supported: () => true, ensureEnvironment: async () => {}, installed: () => true, runtime: () => ({ ckptDir: "/models/music", ffmpeg: "/bin/ffmpeg" }),
    spawn: async (): Promise<WorkerHandle> => ({
      exited: new Promise<number>(() => {}), kill: () => {},
      send: async (request): Promise<WorkerReply> => {
        requests.push(request);
        if (failNext) { failNext = false; return { id: request.id, ok: false, code: "failed", error: "The song could not be made." }; }
        writeFileSync(request.output, new TextEncoder().encode(`\u0000\u0000\u0000 ftypM4A \u0000\u0000\u0000\u0000M4A mp42isom fake-${request.id}`));
        return { id: request.id, ok: true, duration_s: request.duration_s ?? 30, seed: request.seed ?? 1, task: request.task, lrc: null, ms: 5, peak_bytes: 1 };
      },
    }),
  };
}
const clean = () => { musicGen.useDeps(null); __resetJobsForTests(); __resetGovernorForTests(); __resetMusicProvenanceForTests(); rmSync(join(dataDir, "music"), { recursive: true, force: true }); };
beforeEach(() => { requests.length = 0; failNext = false; clean(); __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GB, freeMemoryBytes: 90 * GB, tier: "p128" }); registerMusicJobs(); musicGen.useDeps(deps()); });
afterEach(clean);
const post = (body: Record<string, unknown>) => app.request("/v1/audio/music", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const song = { task: "text2music", caption: "folk, warm, acoustic guitar", lyrics: "[Verse]\nSaturday pancakes", duration_s: 60, seed: 4242, timeout_ms: 5000 };

test("a failed song can be made again with resume_from: same words, same seed, nothing re-sent", async () => {
  failNext = true;
  const failed = await post(song);
  expect(failed.status).toBe(500);
  const { job } = await failed.json() as { job: string };
  const again = await post({ task: "text2music", resume_from: job, timeout_ms: 5000 });
  expect(again.status).toBe(200);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ caption: song.caption, lyrics: song.lyrics, seed: 4242, duration_s: 60 });
  const body = await again.json() as { job: string; resumed_from?: string };
  expect(body.job).not.toBe(job);
  expect(body.resumed_from).toBe(job);
});

test("fields sent with resume_from win over the kept ones (a shorter try)", async () => {
  failNext = true;
  const { job } = await (await post(song)).json() as { job: string };
  const again = await post({ task: "text2music", resume_from: job, duration_s: 30, timeout_ms: 5000 });
  expect(again.status).toBe(200);
  expect(requests[1]).toMatchObject({ lyrics: song.lyrics, seed: 4242, duration_s: 30 });
});

test("a finished song is not kept: resume_from answers 404 with what to do", async () => {
  const done = await post(song);
  const { job } = await done.json() as { job: string };
  const again = await post({ task: "text2music", resume_from: job });
  expect(again.status).toBe(404);
  expect(await again.json()).toMatchObject({ code: "resume_unknown", error: expect.stringContaining("Send the whole request again") });
});

test("resume_from is only for a new song", async () => {
  failNext = true;
  const { job } = await (await post(song)).json() as { job: string };
  const bad = await post({ task: "extend", resume_from: job });
  expect(bad.status).toBe(422);
});
