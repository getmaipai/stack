import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "@/app";
import { clearModelsForTests } from "@/lib/modelStore";
import { getJob, waitForJob } from "@/lib/jobs";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly } from "@/lib/governor";
import { heavyGate } from "@/lib/heavyGate";
import { resetSupervisorForTests, setSupervisorFactoryForTests, scriptedProcess } from "@/lib/supervisor";
import { __resetSettingsForTests } from "@/settings";
import { __setVoiceConversionForTests } from "@/speech/voiceConversion";
import { __realTrainingRunForTests, __setVoiceTrainingForTests, deleteConverter, registerVoiceTrainingJobs, trainingFailure, trainingOptions, type TrainingDeps } from "@/speech/voiceTraining";
import { deleteDataset, VOICE_DATASETS_DIR } from "@/speech/clipPrep";

const DATASET = "ds-cccccccccccccccc";
const json = (path: string, init?: RequestInit) => app.request(path, init);
const seedDataset = (): void => {
  const dir = join(VOICE_DATASETS_DIR(), DATASET); mkdirSync(join(dir, "clips"), { recursive: true });
  writeFileSync(join(dir, "clips", "0000.wav"), new Uint8Array([82, 73, 70, 70]));
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ dataset: DATASET, pieces: 1, reference_seconds: 4, reference_text: "hi", clean_seconds: 4, needed_seconds: 600, more_seconds: 596, enough: false, isolated: false, skipped: 0 }));
};
const fakeTraining = (seen: { options?: unknown }): TrainingDeps => ({
  environment: async () => ({ python: "p", script: "s", source: "src", pretrainG: "g", pretrainD: "d", torchHome: "t" }),
  run: async ({ work, options }, on) => {
    seen.options = options; mkdirSync(work, { recursive: true });
    for (const phase of ["preprocess", "extract", "train", "index"]) { on({ event: "phase", phase }); on({ event: "progress", phase, fraction: 0.5 }); }
    const a = join(work, "a.pth"), b = join(work, "b.pth"), index = join(work, "x.index");
    writeFileSync(a, "first"); writeFileSync(b, "second"); writeFileSync(index, "idx");
    return { checkpoints: [{ epoch: 20, file: a }, { epoch: 40, file: b }], index };
  },
});
// Other test files leave state behind when they run first: a job reset drops this runner, a speech test leaves a request counted as in flight (its audio stream is never read, so every job stays queued), and the governor keeps the last memory picture.
beforeEach(() => { heavyGate.reset(); registerVoiceTrainingJobs(); __resetGovernorForTests(); __setGovernorTuningForTestsOnly({ totalMemoryBytes: 64 * 1024 ** 3, freeMemoryBytes: 48 * 1024 ** 3, tier: "p64" }); clearModelsForTests(); __resetSettingsForTests(); setSupervisorFactoryForTests(async (role) => scriptedProcess(role)); __setVoiceConversionForTests({ installed: () => true, convert: async (audio) => audio }); seedDataset(); });
afterEach(() => { __resetGovernorForTests(); __setVoiceTrainingForTests(null); __setVoiceConversionForTests(null); setSupervisorFactoryForTests(null); resetSupervisorForTests(); clearModelsForTests(); __resetSettingsForTests(); deleteDataset(DATASET); });

test("training settings have defaults and are read from the settings, not from code", () => {
  expect(trainingOptions({})).toMatchObject({ epochs: 100, saveEvery: 20, batchSize: 4, maxHours: 6 });
  expect(trainingOptions({ "stack.voice.training.epochs": 60 }).epochs).toBe(60);
});
test("a training job runs, reports progress, keeps the model and index, and serves them", async () => {
  const seen: { options?: unknown } = {}; __setVoiceTrainingForTests(fakeTraining(seen));
  const started = await json("/v1/voice/train", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataset: DATASET }) });
  expect(started.status).toBe(202);
  const { job } = await started.json() as { job: string };
  await waitForJob(job, 20_000);
  expect(getJob(job)?.state).toBe("done");
  const status = await (await json(`/v1/voice/train/${job}`)).json() as { state: string; progress: number; result: { epochs: number; checkpoints: { epoch: number }[] } };
  expect(status).toMatchObject({ state: "done", progress: 100, result: { epochs: 40, checkpoints: [{ epoch: 20 }, { epoch: 40 }] } });
  expect(seen.options).toMatchObject({ epochs: 100 });
  expect(await (await json(`/v1/voice/train/${job}/model`)).text()).toBe("second");
  expect(await (await json(`/v1/voice/train/${job}/model?epoch=20`)).text()).toBe("first");
  expect(await (await json(`/v1/voice/train/${job}/index`)).text()).toBe("idx");
  expect(((await (await json("/v1/voice/train")).json()) as { converters: unknown[] }).converters).toHaveLength(1);
  expect((await json(`/v1/voice/train/${job}`, { method: "DELETE" })).status).toBe(200);
  expect((await json(`/v1/voice/train/${job}/model`)).status).toBe(404);
  deleteConverter(job);
});
test("a failed training says what went wrong and an unknown dataset is refused", async () => {
  __setVoiceTrainingForTests({ environment: async () => ({ python: "p", script: "s", source: "src", pretrainG: "g", pretrainD: "d", torchHome: "t" }), run: async () => { throw new Error("The train step failed: out of memory"); } });
  const started = await json("/v1/voice/train", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataset: DATASET }) });
  const { job } = await started.json() as { job: string };
  await waitForJob(job, 20_000);
  const status = await (await json(`/v1/voice/train/${job}`)).json() as { state: string; error: string };
  expect(status.state).toBe("failed"); expect(status.error).toContain("out of memory");
  const missing = await json("/v1/voice/train", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataset: "ds-0000000000000000" }) });
  expect(missing.status).toBe(404);
});
test("training is refused with a plain message when the engine is not installed", async () => {
  __setVoiceConversionForTests({ installed: () => false, convert: async (audio) => audio });
  const response = await json("/v1/voice/train", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataset: DATASET }) });
  expect(response.status).toBe(503); expect(((await response.json()) as { error: string }).error).toContain("Install");
});
test("a training stopped by the longest-hours limit says so and what to change", async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: () => void, delay?: number) => realSetTimeout(handler, delay !== undefined && delay >= 3_600_000 ? 20 : delay)) as typeof setTimeout;
  try {
    __setVoiceTrainingForTests({
      environment: async () => ({ python: "p", script: "s", source: "src", pretrainG: "g", pretrainD: "d", torchHome: "t" }),
      run: (_input, _on, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Training was stopped.")), { once: true }); }),
    });
    const started = await json("/v1/voice/train", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataset: DATASET }) });
    const { job } = await started.json() as { job: string };
    await waitForJob(job, 20_000);
    const status = await (await json(`/v1/voice/train/${job}`)).json() as { state: string; error: string };
    expect(status.state).toBe("failed");
    expect(status.error).toContain("longer than 6 hours");
    expect(status.error).toContain("stack.voice.training.max_hours");
    expect(trainingFailure(job)).toContain("longer than 6 hours");
  } finally { globalThis.setTimeout = realSetTimeout; }
});
test("a training started with a signal that is already aborted kills the engine process at once", async () => {
  const realSpawn = Bun.spawn; let killed = 0;
  const child = { stdout: new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }), exited: Promise.resolve(1), kill: () => { killed++; } };
  (Bun as unknown as { spawn: unknown }).spawn = () => child;
  try {
    const stopped = new AbortController(); stopped.abort();
    const environment = { python: "p", script: "s", source: "src", pretrainG: "g", pretrainD: "d", torchHome: "t" };
    await expect(__realTrainingRunForTests({ work: join(VOICE_DATASETS_DIR(), "train-abort-test"), dataset: "d", options: trainingOptions({}), environment }, () => {}, stopped.signal)).rejects.toThrow();
    expect(killed).toBeGreaterThanOrEqual(2);
  } finally { (Bun as unknown as { spawn: unknown }).spawn = realSpawn; rmSync(join(VOICE_DATASETS_DIR(), "train-abort-test"), { recursive: true, force: true }); }
});
