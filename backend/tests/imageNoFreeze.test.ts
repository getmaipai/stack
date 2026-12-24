// IMAGE-NOFREEZE-01: a background cut-out is never frozen for a chat, picture-question or voice request;
// every other image operation still yields, and a frozen job says why and since when.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { heavyGate, PausableProcess, setProtectedPidProvider } from "@/lib/heavyGate";
import { __resetJobsForTests, getJob, registerJobRunner, submitJob, waitForJob } from "@/lib/jobs";
import { __resetGovernorForTests } from "@/lib/governor";
import { ImageToolsService, type ImageToolsDeps, type WorkerHandle, type WorkerRequest } from "@/imagetools/imageTools";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const children: Array<{ pid: number; kill(signal?: number | NodeJS.Signals): void }> = [];
const state = (pid: number) => Bun.spawnSync(["ps", "-o", "state=", "-p", String(pid)], { stdout: "pipe" }).stdout.toString().trim().slice(0, 1);
const isStopped = (pid: number) => state(pid) === "T";
async function until(condition: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (condition()) return true; await Bun.sleep(10); }
  return condition();
}
function sleeper() { const child = Bun.spawn(["sleep", "120"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); children.push(child); return child; }

beforeEach(() => { heavyGate.reset(); process.env.STACK_ISOLATION_TAIL_MS = "2000"; setProtectedPidProvider(() => []); __resetJobsForTests(); __resetGovernorForTests(); });
afterEach(() => {
  heavyGate.reset(); delete process.env.STACK_ISOLATION_TAIL_MS;
  for (const child of children.splice(0)) { try { child.kill("SIGCONT"); child.kill("SIGKILL"); } catch { /* gone */ } }
  __resetJobsForTests(); __resetGovernorForTests();
});

function submitEdit(operation: string) {
  const submitted = submitJob({ kind: "image_edit", role: "image", input: { operation } });
  if (!("job" in submitted)) throw new Error("refused");
  return submitted.job.id;
}

function serviceWith(child: { pid: number; exited: Promise<number> }, seen: { stoppedDuring: boolean[] }): ImageToolsService {
  const dir = mkdtempSync(join(tmpdir(), "imagenofreeze-"));
  const deps: ImageToolsDeps = {
    requirements: () => "requirements.txt", ensureEnvironment: async () => {}, ensureHelper: async () => null, modelPath: () => "/models/x.onnx", tmpDir: () => dir,
    hold: async () => ({ release: () => {} }),
    spawn: async (): Promise<WorkerHandle> => ({
      exited: new Promise<number>(() => {}), kill: () => {}, pausable: new PausableProcess(child.pid, child.exited),
      send: async (request: WorkerRequest) => { await Bun.sleep(150); seen.stoppedDuring.push(isStopped(child.pid)); (await import("node:fs")).writeFileSync(request.output, PNG); return { id: request.id, ok: true, width: 1, height: 1, engine: "e", model: "m", ms: 1 }; },
    }),
  } as ImageToolsDeps;
  return new ImageToolsService(deps);
}

test("the image worker is not stopped for a cut-out during chat, vision or voice, and is stopped for an erase", async () => {
  for (const role of ["chat", "vision", "stt"]) {
    const child = sleeper();
    const seen = { stoppedDuring: [] as boolean[] };
    const service = serviceWith(child, seen);
    const end = heavyGate.begin(role);
    await service.run({ operation: "remove_background", image: PNG });
    expect(seen.stoppedDuring).toEqual([false]);
    expect(isStopped(child.pid)).toBe(false);
    // FACE-LM-01: face_landmarks is exempt too. Measured 2026-12-24 on the Studio, 10 runs each, helper process start included:
    // 320 px picture 85 to 96 ms (median 91), full-size generated still 93 to 121 ms (median 106); both far under the 0.5 s line.
    await service.run({ operation: "face_landmarks", image: PNG });
    expect(seen.stoppedDuring.at(-1)).toBe(false);
    expect(isStopped(child.pid)).toBe(false);
    await Promise.race([service.run({ operation: "erase", image: PNG, mask: PNG }), Bun.sleep(1000)]);
    expect(seen.stoppedDuring.at(-1)).toBe(true);
    end(); service.stop();
    expect(await until(() => !isStopped(child.pid))).toBe(true);
  }
});

test("a frozen job reports paused_for and paused_since on the job read and on the event; both leave at the resume", async () => {
  const child = sleeper();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  registerJobRunner("image_edit", async (job) => {
    const lease = heavyGate.attach({ role: "imagetools", jobId: job.id, worker: new PausableProcess(child.pid, child.exited) });
    try { await hold; return { ok: true }; } finally { lease.detach(); }
  });
  const id = submitEdit("erase");
  expect(await until(() => getJob(id)?.state === "running")).toBe(true);
  const read = async () => (await (await app.request(`/stack/v1/jobs/${id}`)).json()) as { job: { state: string }; paused_for?: string; paused_since?: string };
  expect((await read()).paused_for).toBeUndefined();
  const end = heavyGate.begin("vision");
  const frozen = await read();
  expect(frozen.job.state).toBe("running");
  expect(frozen.paused_for).toBe("vision");
  expect(Number.isNaN(Date.parse(frozen.paused_since ?? ""))).toBe(false);
  expect(heavyGate.pauseInfo(id)?.paused_for).toBe("vision");
  end();
  release();
  expect((await waitForJob(id, 6000))?.state).toBe("done");
  expect((await read()).paused_for).toBeUndefined();
});
