// VIDEO-GEN-01 to 03: the video service, its job API, the LoRA library and the
// pins, driven by a scripted worker (no model, no GPU). The real worker on real
// weights is exercised on a scratch Stack (docs/design in Home, VIDEO-GEN-08);
// one test here runs the real worker's request checks when VIDEO_GEN_PYTHON names
// a prepared environment.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly, admit, getGovernorStatus } from "@/lib/governor";
import { __resetJobsForTests, cancelGeneratorsForMemory, getJob, listJobs, submitJob, waitForJob } from "@/lib/jobs";
import { __resetChoicesForTests } from "@/lib/choicesStore";
import { STACK_MODELS, STACK_VIDEO_MODEL, STACK_VIDEO_TOKENIZER } from "@/lib/modelCatalog";
import { PROFILE_TIERS } from "@/profiles";
import { ENGINE_BINARIES, MANAGED_RUNTIMES } from "@/lib/engineCatalog";
import { registerVideoJobs, stashClip, unstashClip, VIDEO_JOB_KIND } from "@/video/jobs";
import { importLora, listLoras, LoraError, readLoraHeader, resolveLoras, updateLora, removeLora, licenceClass } from "@/video/loras";
import { __resetProvenanceForTests, recordGeneratedImage, wasGeneratedHere } from "@/video/provenance";
import { commitResult, deleteResult, readResult, resultsRoot, sweepResults, workDir, type VideoResultMeta } from "@/video/results";
import { memoryVerdict, overallPercent, tierAvailability, VideoError, videoGen, videoRequirementsFileFor, videoRoleState, VideoGenService, workerHandle, type VideoGenDeps, type WorkerEvent, type WorkerHandle, type WorkerReply, type WorkerRequest } from "@/video/videoGen";
import { dataDir, logsDir } from "@/lib/paths";
import { StackVideoReceipt } from "@maipai/spec/stack/ts/stack-video-receipt.js";
import { sha256Hex } from "@/video/receipt";
import { __resetGenHistoryForTests, GenTracker, historyKey, recordRun, VIDEO_STAGES } from "@/lib/genProgress";
import { removeWorkerDir, startLeakyWorker, waitForWorkerRequest, waitForWorkerTreeGone, waitForWorkerPids } from "./helpers/leakyWorker";

const GB = 1_073_741_824;
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PNG_B64 = Buffer.from(PNG).toString("base64");

let spawned = 0;
let killed = 0;
const requests: WorkerRequest[] = [];

type Script = (request: WorkerRequest, emit: (event: WorkerEvent) => void) => Promise<WorkerReply> | WorkerReply;
const okReply = (request: WorkerRequest): WorkerReply => ({ id: request.id, ok: true, width: request.width, height: request.height, frames: request.num_frames, fps: 24, seed: request.seed, ms: 1234, peak_bytes: 44_000_000_000 });

function scripted(script: Script = okReply, over: Partial<VideoGenDeps> = {}): VideoGenDeps {
  return {
    supported: () => true,
    ensureEnvironment: async () => {},
    paths: () => ({ modelDir: "/models/video", tokenizerDir: "/models/tok" }),
    spawn: async (): Promise<WorkerHandle> => {
      spawned += 1;
      let end!: (code: number) => void;
      const exited = new Promise<number>((done) => { end = done; });
      return {
        exited,
        kill: () => { killed += 1; end(143); },
        send: async (request, options) => {
          requests.push(request);
          const reply = await Promise.race([script(request, options.onEvent), exited.then(() => ({ id: request.id, ok: false, code: "worker_stopped", error: "The video engine stopped before the clip was finished. Try again." }) as WorkerReply)]);
          if (reply.ok) { writeFileSync(request.output, "MP4DATA-0123456789"); writeFileSync(request.poster, "JPEGDATA"); }
          return reply;
        },
      };
    },
    ...over,
  };
}

function clean(): void {
  videoGen.useDeps(null);
  __resetJobsForTests(); __resetGovernorForTests(); __resetProvenanceForTests(); __resetChoicesForTests();
  rmSync(join(dataDir, "video"), { recursive: true, force: true }); rmSync(join(dataDir, "loras"), { recursive: true, force: true });
  rmSync(join(dataDir, "tmp", "video"), { recursive: true, force: true });
}
beforeEach(() => {
  spawned = 0; killed = 0; requests.length = 0;
  clean();
  __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GB, freeMemoryBytes: 90 * GB, tier: "p128" });
  registerVideoJobs();
});
afterEach(() => { delete process.env.VIDEO_IDLE_MS; delete process.env.VIDEO_RESULT_KEEP; delete process.env.VIDEO_RESULT_TTL_MS; clean(); });

const post = (body: Record<string, unknown>) => app.request("/v1/videos/generations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });

/** A safetensors file whose header says what a Wan LoRA's does (the tensors themselves are empty: the Stack reads only the header). */
function loraFile(name: string, options: { dim?: number; metadata?: Record<string, string>; keys?: "AB" | "down-up"; modules?: number } = {}): string {
  const dim = options.dim ?? 3072;
  const header: Record<string, unknown> = {};
  if (options.metadata) header.__metadata__ = options.metadata;
  const [a, b] = options.keys === "down-up" ? ["lora_down", "lora_up"] : ["lora_A", "lora_B"];
  for (let i = 0; i < (options.modules ?? 3); i++) {
    header[`diffusion_model.blocks.${i}.self_attn.q.${a}.weight`] = { dtype: "F16", shape: [16, dim], data_offsets: [0, 0] };
    header[`diffusion_model.blocks.${i}.self_attn.q.${b}.weight`] = { dtype: "F16", shape: [dim, 16], data_offsets: [0, 0] };
  }
  if ((options.modules ?? 3) === 0) header["something.weight"] = { dtype: "F16", shape: [4, 4], data_offsets: [0, 0] };
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(8); length.writeBigUInt64LE(BigInt(json.length));
  const dir = mkdtempSync(join(tmpdir(), "lora-"));
  const path = join(dir, `${name}.safetensors`);
  writeFileSync(path, Buffer.concat([length, json, Buffer.from(name)]));
  return path;
}
const lora = (name: string, over: Record<string, unknown> = {}) => importLora({ path: loraFile(name, over as never), name, licence: "apache-2.0", ...(over.classification ? { classification: over.classification as never } : {}) });

// ---- the job API ----

test("a clip is made, polled to done, fetched with and without a range, and deleted", async () => {
  videoGen.useDeps(scripted((request, emit) => { emit({ id: request.id, event: "phase", phase: "rendering", percent: 50 }); return okReply(request); }));
  const response = await post({ prompt: "a paper boat", seed: 7, timeout_ms: 5000 });
  expect(response.status).toBe(200);
  const body = await response.json() as { job: string; data: Array<Record<string, unknown>> };
  expect(body.data[0]).toMatchObject({ width: 832, height: 480, frames: 121, fps: 24, seconds: 5, seed: 7, mode: "text-to-video", model: STACK_VIDEO_MODEL.id, content_type: "video/mp4", lora_ids: [] });
  expect(response.headers.get("x-maipai-engine")).toBeDefined();
  expect(requests[0]).toMatchObject({ num_frames: 121, width: 832, height: 480, seed: 7, loras: [], image: null });
  const status = await (await get(`/v1/videos/generations/${body.job}`)).json() as Record<string, unknown>;
  expect(status).toMatchObject({ state: "done", phase: "ready", progress: 100, error: null });
  const full = await get(body.data[0]!.url as string);
  expect(full.headers.get("content-type")).toBe("video/mp4");
  expect(await full.text()).toBe("MP4DATA-0123456789");
  const part = await get(body.data[0]!.url as string, { range: "bytes=2-5" });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe("bytes 2-5/18");
  expect(await part.text()).toBe("4DAT");
  const tail = await get(body.data[0]!.url as string, { range: "bytes=-4" });
  expect(await tail.text()).toBe("6789");
  expect((await get(body.data[0]!.poster_url as string)).headers.get("content-type")).toBe("image/jpeg");
  expect((await app.request(`/v1/videos/generations/${body.job}`, { method: "DELETE" })).status).toBe(200);
  expect((await get(body.data[0]!.url as string)).status).toBe(404);
  expect((await get(`/v1/videos/generations/${body.job}`)).status).toBe(404);
  // The governor admission is back, and the work folder is gone.
  expect(getGovernorStatus().loaded.map((item) => [item.id, item.kind])).toEqual([["video-worker", "jit"]]);
  expect(existsSync(workDir(body.job))).toBe(false);
});

test("a job removes the audio file it was given when it ends", async () => {
  videoGen.useDeps(scripted((request) => okReply(request)));
  const dir = mkdtempSync(join(tmpdir(), "clip-audio-"));
  const audio = join(dir, "speech.wav");
  writeFileSync(audio, "a");
  stashClip("audio-leak", { prompt: "p", negativePrompt: null, image: null, width: 832, height: 480, frames: 121, seed: 1, loras: [], loraIds: [], audioFile: audio });
  const submitted = submitJob({ kind: VIDEO_JOB_KIND, role: "video", input: { token: "audio-leak", seed: 1, quality: "quick", lora_ids: [] } });
  expect("job" in submitted).toBe(true);
  if ("job" in submitted) await waitForJob(submitted.job.id, 4000);
  expect(existsSync(audio)).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test("video quiet-window request fields are accepted and omitted when absent", async () => {
  videoGen.useDeps(scripted((request, emit) => { emit({ id: request.id, event: "phase", phase: "rendering", percent: 50 }); return okReply(request); }));
  const response = await post({ prompt: "quiet clip", quiet_seconds: 30, timeout_ms: 5000 });
  expect(response.status).toBe(200);
  const invalid = await post({ prompt: "invalid quiet", quiet_seconds: 10, timeout_ms: 20 });
  expect(invalid.status).toBe(400);
});

test("neither the prompt nor the picture is kept in a job record, on the feed or in the result store", async () => {
  videoGen.useDeps(scripted());
  recordGeneratedImage(PNG);
  const response = await post({ prompt: "SECRET-PROMPT-WORDS", negative_prompt: "SECRET-NEGATIVE", image: PNG_B64, image_source: "generated", timeout_ms: 5000 });
  expect(response.status).toBe(200);
  const body = await response.json() as { job: string };
  expect(JSON.stringify(listJobs())).not.toContain("SECRET");
  expect(JSON.stringify(getJob(body.job))).not.toContain(PNG_B64);
  const meta = readFileSync(join(resultsRoot(), body.job, "meta.json"), "utf8");
  expect(meta).not.toContain("SECRET");
  expect(JSON.parse(meta)).toMatchObject({ mode: "image-to-video", model: STACK_VIDEO_MODEL.id });
  expect(requests[0]!.prompt).toBe("SECRET-PROMPT-WORDS");
  expect(requests[0]!.image).toContain("reference.bin");
});

test("past timeout_ms the answer is 202 with the job; the status shows the phase and progress; cancel stops the worker and returns the memory", async () => {
  videoGen.useDeps(scripted((request, emit) => new Promise<WorkerReply>(() => { emit({ id: request.id, event: "phase", phase: "decoding", percent: 50 }); })));
  const response = await post({ prompt: "a long one", timeout_ms: 50 });
  expect(response.status).toBe(202);
  const { job } = await response.json() as { job: string };
  await Bun.sleep(30);
  const status = await (await get(`/v1/videos/generations/${job}`)).json() as { state: string; phase: string; progress: number; phase_progress: number };
  expect(status).toMatchObject({ state: "running", phase: "decoding", phase_progress: 50 });
  expect(status.progress).toBe(overallPercent("decoding", 50));
  expect(getGovernorStatus().loaded.map((item) => item.kind)).toEqual(["generator"]);
  const cancelled = await app.request(`/v1/videos/generations/${job}`, { method: "DELETE" });
  expect(await cancelled.json()).toEqual({ job, state: "cancelled" });
  await Bun.sleep(30);
  expect(killed).toBe(1);
  expect(getGovernorStatus().loaded).toHaveLength(0);
  expect((await (await get(`/v1/videos/generations/${job}`)).json() as { state: string }).state).toBe("cancelled");
});

test("a clip the memory watchdog stops ends cancelled with code memory_cancelled; a person's cancel stays cancelled; a refusal at submit stays no_memory", async () => {
  videoGen.useDeps(scripted((request, emit) => new Promise<WorkerReply>(() => { emit({ id: request.id, event: "phase", phase: "rendering", percent: 30 }); })));
  const response = await post({ prompt: "stopped by the watchdog", timeout_ms: 50 });
  const { job } = await response.json() as { job: string };
  await Bun.sleep(30);
  expect(cancelGeneratorsForMemory("running", "Stopped: this computer got too busy.")).toEqual([job]);
  await Bun.sleep(30);
  expect(await (await get(`/v1/videos/generations/${job}`)).json()).toMatchObject({ state: "cancelled", phase: "paused: low memory", code: "memory_cancelled", error: "Stopped: this computer got too busy." });
  // A person's Stop.
  const second = await (await post({ prompt: "stopped by a person", timeout_ms: 50 })).json() as { job: string };
  await Bun.sleep(30);
  await app.request(`/v1/videos/generations/${second.job}`, { method: "DELETE" });
  await Bun.sleep(30);
  expect(await (await get(`/v1/videos/generations/${second.job}`)).json()).toMatchObject({ state: "cancelled", code: "cancelled" });
});

test("cancel stops the video worker and its child process", async () => {
  process.env.MAIPAI_TEST_NO_PORTS = "1";
  let dir = "";
  videoGen.useDeps(scripted(okReply, { spawn: async () => { const started = startLeakyWorker(workerHandle); dir = started.dir; return started.worker; } }));
  try {
    // A long deadline: the cancel below is what must stop the tree, not a deadline that could fire before the child exists.
    const response = await post({ prompt: "quiet clip", timeout_ms: 5000 });
    const { job } = await response.json() as { job: string };
    for (let i = 0; i < 500 && !dir; i++) await Bun.sleep(20);
    const pids = await waitForWorkerPids(join(dir, "pids"));
    await waitForWorkerRequest(join(dir, "accepted"));
    await app.request(`/v1/videos/generations/${job}`, { method: "DELETE" });
    expect(await waitForWorkerTreeGone(pids)).toBe(true);
  } finally { videoGen.stop(); if (dir) removeWorkerDir(dir); }
}, 30_000);

test("a second clip waits behind the first with its position; the fifth is refused", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  videoGen.useDeps(scripted(async (request) => { await gate; return okReply(request); }));
  const jobs: string[] = [];
  for (let i = 0; i < 4; i++) jobs.push(((await (await post({ prompt: `clip ${i}`, timeout_ms: 20 })).json()) as { job: string }).job);
  const second = await (await get(`/v1/videos/generations/${jobs[1]}`)).json() as { state: string; phase: string; position: number | null };
  expect(second).toMatchObject({ state: "queued", phase: "queued", position: 1 });
  const refused = await post({ prompt: "one too many", timeout_ms: 20 });
  expect(refused.status).toBe(429);
  expect(((await refused.json()) as { code: string }).code).toBe("queue_full");
  release();
  for (let waited = 0; requests.length < 4 && waited < 5000; waited += 50) await Bun.sleep(50);   // poll, not a fixed sleep: a loaded machine is slower than 200 ms
  expect(requests).toHaveLength(4);
  expect(spawned).toBe(1);
});

test("a failed clip carries the worker's code and status; an out-of-memory failure restarts the worker for the next clip", async () => {
  let first = true;
  videoGen.useDeps(scripted((request) => { if (first) { first = false; return { id: request.id, ok: false, code: "out_of_memory", error: "The computer ran out of memory while making the clip. Close other big apps and try again." }; } return okReply(request); }));
  const failed = await post({ prompt: "too big", timeout_ms: 5000 });
  expect(failed.status).toBe(507);
  expect(await failed.json()).toMatchObject({ code: "out_of_memory", error: expect.stringContaining("Close other big apps") });
  const again = await post({ prompt: "again", timeout_ms: 5000 });
  expect(again.status).toBe(200);
  expect(spawned).toBe(2);
});

test("video is off below 128 GB, not installed without the model, and refused with the numbers when it cannot fit beside what is resident", async () => {
  videoGen.useDeps(scripted());
  __setGovernorTuningForTestsOnly({ tier: "p32", totalMemoryBytes: 32 * GB, freeMemoryBytes: 24 * GB });
  const off = await post({ prompt: "x" });
  expect(off.status).toBe(503);
  expect(await off.json()).toMatchObject({ code: "not_available_on_this_computer", error: expect.stringContaining("128 GB of memory") });
  __setGovernorTuningForTestsOnly({ tier: "p128", totalMemoryBytes: 128 * GB, freeMemoryBytes: 90 * GB });
  videoGen.useDeps(scripted(okReply, { paths: () => null }));
  const missing = await post({ prompt: "x" });
  expect(missing.status).toBe(503);
  expect(((await missing.json()) as { code: string }).code).toBe("not_installed");
  videoGen.useDeps(scripted());
  __setGovernorTuningForTestsOnly({ tier: "p128", totalMemoryBytes: 64 * GB, freeMemoryBytes: 60 * GB });
  await admit({ id: "chat", kind: "resident", requestedBytes: 28 * GB, pinned: true });
  const full = await post({ prompt: "x" });
  expect(full.status).toBe(503);
  expect(await full.json()).toMatchObject({ code: "no_memory", error: "Not enough free memory for video right now. Close other big jobs, or try again in a few minutes." });
  expect((await memoryVerdict()).ok).toBe(false);
  expect(tierAvailability("p128").available).toBe(true);
  expect(tierAvailability("p64")).toMatchObject({ available: false, code: "not_available_on_this_computer" });
  expect(tierAvailability("p16").available).toBe(false);
});

test("size and length are held to the measured limits", async () => {
  videoGen.useDeps(scripted());
  for (const size of ["1280x704", "832x481", "128x128", "480x864"]) {
    const response = await post({ prompt: "x", size });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { code: string }).code).toBe("bad_size");
  }
  // Past Quick's 5 seconds is refused; past every model's ceiling is a malformed request.
  const tooLong = await post({ prompt: "x", seconds: 6 });
  expect(tooLong.status).toBe(422);
  expect(await tooLong.json()).toMatchObject({ code: "bad_seconds" });
  expect((await post({ prompt: "x", seconds: 11 })).status).toBe(400);
  expect((await post({ prompt: "x", seconds: 0 })).status).toBe(400);
  expect((await post({ prompt: "" })).status).toBe(400);
  const portrait = await post({ prompt: "x", size: "480x832", seconds: 2, timeout_ms: 5000 });
  expect(portrait.status).toBe(200);
  expect(requests[0]).toMatchObject({ width: 480, height: 832, num_frames: 49 });
});

test("the model id of the video role never reaches the clip runner through the images route", async () => {
  videoGen.useDeps(scripted());
  const response = await app.request("/v1/images/generations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "video", prompt: "x" }) });
  expect(response.status).toBe(503);
  expect(requests).toHaveLength(0);
});

// ---- the reference picture gate (VIDEO-GEN-12) ----

test("any picture can start a clip, whatever it is labelled and wherever it came from", async () => {
  videoGen.useDeps(scripted());
  expect((await post({ prompt: "x", image: PNG_B64, timeout_ms: 5000 })).status).toBe(200);
  expect((await post({ prompt: "x", image: PNG_B64, image_source: "uploaded", timeout_ms: 5000 })).status).toBe(200);
  expect((await post({ prompt: "x", image: PNG_B64, image_source: "generated", timeout_ms: 5000 })).status).toBe(200);
  const junk = await post({ prompt: "x", image: Buffer.from("not a picture at all").toString("base64"), image_source: "generated" });
  expect(((await junk.json()) as { code: string }).code).toBe("bad_image");
  expect(wasGeneratedHere(new Uint8Array([1, 2, 3]))).toBe(false);
});

test("the poster of a clip this Stack made counts as a picture made here", async () => {
  videoGen.useDeps(scripted());
  const made = await post({ prompt: "x", timeout_ms: 5000 });
  expect(made.status).toBe(200);
  expect(wasGeneratedHere(new TextEncoder().encode("JPEGDATA"))).toBe(true);
});

// ---- LoRAs in a job ----

test("a job applies only the LoRAs it names, at the strength it names, and an all-ages job never applies an adult-only one", async () => {
  videoGen.useDeps(scripted());
  const style = await lora("style", { classification: "all-ages" });
  const adult = await lora("adult-look");
  expect(style.classification).toBe("all-ages");
  expect(adult.classification).toBe("adult-only");
  const ok = await post({ prompt: "x", loras: [{ id: style.id, strength: 0.6 }], audience: "all-ages", timeout_ms: 5000 });
  expect(ok.status).toBe(200);
  expect(requests[0]!.loras).toEqual([[expect.stringContaining(`${style.id}.safetensors`), 0.6]]);
  expect(((await ok.json()) as { data: Array<{ lora_ids: string[] }> }).data[0]!.lora_ids).toEqual([style.id]);
  const blocked = await post({ prompt: "x", loras: [{ id: adult.id }] });
  expect(blocked.status).toBe(422);
  expect(((await blocked.json()) as { code: string }).code).toBe("lora_not_allowed");
  const allowed = await post({ prompt: "x", loras: [{ id: adult.id }], audience: "adult", timeout_ms: 5000 });
  expect(allowed.status).toBe(200);
  expect(requests[1]!.loras[0]![1]).toBe(1);
  const unknown = await post({ prompt: "x", loras: [{ id: "lora-0000000000000000" }], audience: "adult" });
  expect(((await unknown.json()) as { code: string }).code).toBe("unknown_lora");
  expect((await post({ prompt: "x", loras: [{ id: style.id, strength: 3 }] })).status).toBe(400);
});

// ---- the LoRA library ----

test("a LoRA is added with its hash, rank, licence and class; a second add is refused; edits and removal work", async () => {
  const path = loraFile("watercolour");
  const record = await importLora({ path, name: "Watercolour", licence: "MIT", sourceUrl: "https://example.com/watercolour", triggerWords: ["wtrclr style"], classification: "all-ages", addedBy: "adult-1" });
  expect(record).toMatchObject({ name: "Watercolour", base_model: "wan2.2-ti2v-5b", rank: 16, modules: 3, licence_class: "free", classification: "all-ages", strength_default: 1, trigger_words: ["wtrclr style"], added_by: "adult-1" });
  expect(record.id).toBe(`lora-${record.sha256.slice(0, 16)}`);
  expect(existsSync(join(dataDir, "video", "loras", `${record.id}.safetensors`))).toBe(true);
  await expect(importLora({ path, name: "Again", licence: "mit" })).rejects.toMatchObject({ code: "already_added", status: 409 });
  const edited = await updateLora(record.id, { name: "Watercolour 2", strengthDefault: 0.8, classification: "adult-only" });
  expect(edited).toMatchObject({ name: "Watercolour 2", strength_default: 0.8, classification: "adult-only" });
  expect(listLoras()).toHaveLength(1);
  const list = await (await get("/stack/v1/video/loras")).json() as { loras: Array<{ id: string }>; max_per_clip: number };
  expect(list.loras.map((entry) => entry.id)).toEqual([record.id]);
  expect(list.max_per_clip).toBe(4);
  expect(await removeLora(record.id)).toBe(true);
  expect(existsSync(join(dataDir, "video", "loras", `${record.id}.safetensors`))).toBe(false);
  expect(await removeLora(record.id)).toBe(false);
});

test("a LoRA for another model, a file that is not a LoRA, and a licence nobody acknowledged are refused with what to do", async () => {
  await expect(lora("big", { dim: 5120 })).rejects.toMatchObject({ code: "wrong_base_model", status: 422 });
  await expect(lora("small", { dim: 1536 })).rejects.toMatchObject({ code: "wrong_base_model" });
  await expect(lora("odd", { dim: 2048 })).rejects.toMatchObject({ code: "wrong_base_model" });
  await expect(lora("empty", { modules: 0 })).rejects.toMatchObject({ code: "not_a_lora" });
  const text = join(mkdtempSync(join(tmpdir(), "lora-")), "x.safetensors");
  writeFileSync(text, "this is not a safetensors file at all");
  await expect(importLora({ path: text, name: "x", licence: "mit" })).rejects.toMatchObject({ code: "not_safetensors" });
  const nc = loraFile("noncommercial");
  await expect(importLora({ path: nc, name: "nc", licence: "cc-by-nc-sa-4.0" })).rejects.toMatchObject({ code: "licence_acknowledgement_required" });
  const acknowledged = await importLora({ path: nc, name: "nc", licence: "cc-by-nc-sa-4.0", licenceAcknowledged: true });
  expect(acknowledged.licence_class).toBe("acknowledged");
  expect(licenceClass("Apache-2.0")).toBe("free");
  expect(licenceClass("unknown")).toBe("acknowledged");
  await expect(importLora({ path: loraFile("lic"), name: "l", licence: "" })).rejects.toMatchObject({ code: "licence_required" });
  expect(readLoraHeader(loraFile("down", { keys: "down-up" })).modules).toBe(3);
});

test("uncertain means adult-only; a file whose own metadata names adult content cannot be all-ages; a minor in a sexual context is never added", async () => {
  expect((await lora("plain")).classification).toBe("adult-only");
  const adult = await importLora({ path: loraFile("lewd-pack", { metadata: { ss_tag_frequency: JSON.stringify({ a: { nsfw: 12, "1girl": 40 } }) } }), name: "Pack", licence: "mit", classification: "all-ages" });
  expect(adult.classification).toBe("adult-only");
  expect(adult.classification_note).toContain("names adult content");
  await expect(updateLora(adult.id, { classification: "all-ages" })).rejects.toMatchObject({ code: "classification_locked", status: 409 });
  await expect(importLora({ path: loraFile("loli-style"), name: "x", licence: "mit" })).rejects.toMatchObject({ code: "lora_refused" });
  await expect(importLora({ path: loraFile("kid-set", { metadata: { ss_tag_frequency: "{\"x\":{\"nude\":3,\"child\":9}}" } }), name: "kid", licence: "mit" })).rejects.toMatchObject({ code: "lora_refused" });
  // Words that only look alike do not trip it.
  expect((await importLora({ path: loraFile("sussex-skies", { metadata: { name: "Sussex Dickens" } }), name: "Skies", licence: "mit", classification: "all-ages" })).classification).toBe("all-ages");
});

test("a changed file is caught before it is applied", async () => {
  const record = await lora("steady", { classification: "all-ages" });
  const file = join(dataDir, "video", "loras", `${record.id}.safetensors`);
  writeFileSync(file, "tampered after it was added");
  await expect(resolveLoras([{ id: record.id }], "adult")).rejects.toMatchObject({ code: "lora_changed" });
  await expect(resolveLoras([{ id: record.id }, { id: record.id }], "adult")).rejects.toMatchObject({ code: "duplicate_lora" });
  await expect(resolveLoras(Array.from({ length: 5 }, (_, i) => ({ id: `lora-${String(i).repeat(16)}` })), "adult")).rejects.toBeInstanceOf(LoraError);
});

test("the library routes take a multipart upload and answer in plain words", async () => {
  const path = loraFile("route-lora");
  const form = new FormData();
  form.set("file", new File([readFileSync(path)], "route-lora.safetensors"));
  form.set("name", "Route LoRA"); form.set("licence", "apache-2.0"); form.set("trigger_words", "a, b");
  const added = await app.request("/stack/v1/video/loras", { method: "POST", body: form });
  expect(added.status).toBe(200);
  const record = await added.json() as { id: string; trigger_words: string[]; classification: string };
  expect(record.trigger_words).toEqual(["a", "b"]);
  expect(record.classification).toBe("adult-only");
  const patched = await app.request(`/stack/v1/video/loras/${record.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ classification: "all-ages", strength_default: 0.7 }) });
  expect(await patched.json()).toMatchObject({ classification: "all-ages", strength_default: 0.7 });
  const again = new FormData();
  again.set("file", new File([readFileSync(path)], "route-lora.safetensors")); again.set("name", "Dup"); again.set("licence", "mit");
  expect((await app.request("/stack/v1/video/loras", { method: "POST", body: again })).status).toBe(409);
  const wrong = new FormData();
  wrong.set("file", new File([readFileSync(loraFile("fat", { dim: 5120 }))], "fat.safetensors")); wrong.set("name", "Fat"); wrong.set("licence", "mit");
  const refused = await app.request("/stack/v1/video/loras", { method: "POST", body: wrong });
  expect(refused.status).toBe(422);
  expect(((await refused.json()) as { error: string }).error).toContain("different video model");
  expect((await app.request(`/stack/v1/video/loras/${record.id}`, { method: "DELETE" })).status).toBe(200);
  expect((await app.request(`/stack/v1/video/loras/${record.id}`, { method: "DELETE" })).status).toBe(404);
});

// ---- the service ----

test("one worker serves clips one at a time, reports the phases in order, and exits when idle", async () => {
  process.env.VIDEO_IDLE_MS = "30";
  const service = new VideoGenService(scripted((request, emit) => { for (const phase of ["rendering", "decoding", "encoding"] as const) emit({ id: request.id, event: "phase", phase, percent: 100 }); return okReply(request); }));
  const phases: string[] = [];
  const input = (name: string) => ({ prompt: "x", negativePrompt: null, imagePath: null, width: 832, height: 480, frames: 121, seed: 1, loras: [], outputDir: join(tmpdir(), `video-svc-${name}-${process.pid}`) });
  await Promise.all([service.run(input("a"), { jobId: "job-a", onPhase: (phase) => phases.push(phase) }), service.run(input("b"), { jobId: "job-b" })]);
  expect(spawned).toBe(1);
  expect(phases.filter((phase, index) => phases.indexOf(phase) === index)).toEqual(["setting up", "loading", "rendering", "decoding", "encoding"]);
  expect(service.status().state).toBe("idle");
  expect(videoRoleState(service).state).toBe("ready");
  await Bun.sleep(100);
  expect(killed).toBe(1);
  expect(service.status().state).toBe("needs-setup");
  expect(videoRoleState(service).state).toBe("installed");
});

test("ENGINE-IDLE-01: a second clip inside the idle window reuses the loaded worker; one after it loads again", async () => {
  process.env.VIDEO_IDLE_MS = "150";
  const service = new VideoGenService(scripted());
  const input = (name: string) => ({ prompt: "x", negativePrompt: null, imagePath: null, width: 832, height: 480, frames: 121, seed: 1, loras: [], outputDir: join(tmpdir(), `video-idle-${name}-${process.pid}`) });
  await service.run(input("a"), { jobId: "idle-a" });
  await Bun.sleep(60);
  await service.run(input("b"), { jobId: "idle-b" });
  expect(spawned).toBe(1);
  expect(killed).toBe(0);
  await Bun.sleep(300);
  expect(killed).toBe(1);
  await service.run(input("c"), { jobId: "idle-c" });
  expect(spawned).toBe(2);
  service.stop();
});

test("the first clip builds the environment and says so; a failed build says what to check; no model is a 503 with no worker", async () => {
  const phasesSeen: string[] = [];
  const building = new VideoGenService(scripted(okReply, { ensureEnvironment: async (onProgress) => { onProgress("packages"); } }));
  await building.run({ prompt: "x", negativePrompt: null, imagePath: null, width: 832, height: 480, frames: 121, seed: 1, loras: [], outputDir: join(tmpdir(), `video-env-${process.pid}`) }, { jobId: "job-1", onPhase: (phase) => phasesSeen.push(phase) });
  expect(phasesSeen[0]).toBe("setting up");
  building.stop();
  const failing = new VideoGenService(scripted(okReply, { ensureEnvironment: async () => { throw new Error("uv exited 2: network unreachable"); } }));
  const error = await failing.run({ prompt: "x", negativePrompt: null, imagePath: null, width: 832, height: 480, frames: 121, seed: 1, loras: [], outputDir: "/tmp/never" }, { jobId: "job-2" }).catch((caught) => caught as VideoError);
  expect(error).toBeInstanceOf(VideoError);
  expect((error as VideoError).message).toContain("internet connection");
  const bare = new VideoGenService(scripted(okReply, { paths: () => null }));
  const missing = await bare.run({ prompt: "x", negativePrompt: null, imagePath: null, width: 832, height: 480, frames: 121, seed: 1, loras: [], outputDir: "/tmp/never" }, { jobId: "job-3" }).catch((caught) => caught as VideoError);
  expect((missing as VideoError).code).toBe("model_missing");
  expect(spawned).toBe(1);
  expect(bare.status().state).toBe("not-installed");
});

test("overall progress is weighted by where the time goes and never goes backwards", () => {
  const steps = [["loading", 0], ["loading", 100], ["rendering", 0], ["rendering", 100], ["decoding", 0], ["decoding", 50], ["decoding", 100], ["encoding", 0], ["encoding", 100]] as const;
  const values = steps.map(([phase, percent]) => overallPercent(phase, percent));
  expect(values).toEqual([...values].sort((a, b) => a - b));
  expect(values[0]).toBe(0);
  expect(values.at(-1)).toBe(100);
  expect(overallPercent("decoding", 0)).toBe(13);
});

// A fake child process for the line protocol.
function fakeChild() {
  const out = new TransformStream<Uint8Array, Uint8Array>();
  const err = new TransformStream<Uint8Array, Uint8Array>();
  const input: string[] = [];
  let end!: (code: number) => void;
  const exited = new Promise<number>((done) => { end = done; });
  const writer = out.writable.getWriter();
  const encode = (value: unknown) => writer.write(new TextEncoder().encode(`${typeof value === "string" ? value : JSON.stringify(value)}\n`));
  return { child: { stdin: { write: (data: string) => { input.push(data); }, flush: () => {} }, stdout: out.readable, stderr: err.readable, exited, kill: () => end(143) }, input, send: encode, end };
}

test("the line protocol: ready, phase events for this job only, one reply, a stop mid-clip, and a deadline", async () => {
  const fake = fakeChild();
  const worker = workerHandle(fake.child as never);
  await fake.send({ ready: true });
  const events: string[] = [];
  const sending = worker.send({ id: "j1" } as WorkerRequest, { deadlineMs: 5000, onEvent: (event) => { if (event.event === "phase") events.push(`${event.phase}:${event.percent}`); } });
  await Bun.sleep(10);
  expect(JSON.parse(fake.input[0]!).id).toBe("j1");
  await fake.send("log noise that is not json");
  await fake.send({ id: "other", event: "phase", phase: "decoding", percent: 9 });
  await fake.send({ id: "j1", event: "phase", phase: "rendering", percent: 40 });
  await fake.send({ id: "j1", ok: true, width: 832 });
  expect(await sending).toMatchObject({ ok: true, width: 832 });
  expect(events).toEqual(["rendering:40"]);
  const stopped = worker.send({ id: "j2" } as WorkerRequest, { deadlineMs: 5000, onEvent: () => {} });
  await Bun.sleep(10);
  fake.end(1);
  expect(await stopped).toMatchObject({ ok: false, code: "worker_stopped" });
  const slow = fakeChild();
  const timed = workerHandle(slow.child as never);
  await slow.send({ ready: true });
  expect(await timed.send({ id: "j3" } as WorkerRequest, { deadlineMs: 30, onEvent: () => {} })).toMatchObject({ ok: false, code: "timeout" });
});

// ---- results ----

test("results keep the newest few for a day, and a swept clip is gone", () => {
  process.env.VIDEO_RESULT_KEEP = "2";
  const make = (n: number): VideoResultMeta => {
    const job = `job-00000000-0000-0000-0000-00000000000${n}`;
    const work = workDir(job); mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "video.mp4"), "v"); writeFileSync(join(work, "poster.jpg"), "p");
    const meta: VideoResultMeta = { job, created: 1, width: 832, height: 480, frames: 121, fps: 24, seconds: 5, seed: n, model: "m", mode: "text-to-video", lora_ids: [], ms: 1, bytes: 1, poster_bytes: 1, mlx_peak_gb: null };
    commitResult(meta, work);
    utimesSync(join(resultsRoot(), job), new Date(Date.now() - (10 - n) * 1000), new Date(Date.now() - (10 - n) * 1000));
    return meta;
  };
  const metas = [1, 2, 3].map(make);
  expect(readdirSync(resultsRoot()).sort()).toEqual([metas[1]!.job, metas[2]!.job].sort());
  expect(readResult(metas[0]!.job)).toBeNull();
  process.env.VIDEO_RESULT_TTL_MS = "1";
  expect(sweepResults(Date.now() + 5000)).toBe(2);
  expect(deleteResult(metas[2]!.job)).toBe(false);
  expect(readResult("../../etc/passwd")).toBeNull();
});

// ---- VF-RECEIPT-01: the receipt ----

test("a clip's receipt is served on the job's own route with its true facts, and neither the status, the entry nor the log carries the prompt or a hash", async () => {
  videoGen.useDeps(scripted());
  const prompt = "zebra-9181 secret prompt words";
  const response = await post({ prompt, seed: 7, image: `data:image/png;base64,${PNG_B64}`, timeout_ms: 5000 });
  const body = await response.json() as { job: string; data: Array<Record<string, unknown>> };
  expect(body.data[0]).toMatchObject({ receipt_url: `/v1/videos/generations/${body.job}/receipt.json`, delivered_is: "native", native: { width: 832, height: 480, kept: false } });
  // The file Home downloads today is still the default and is the model's file here (no derived copy was made).
  expect(await (await get(body.data[0]!.url as string)).text()).toBe("MP4DATA-0123456789");
  const answer = await get(body.data[0]!.receipt_url as string);
  expect(answer.status).toBe(200); expect(answer.headers.get("cache-control")).toBe("no-store");
  const text = await answer.text();
  const receipt = StackVideoReceipt.parse(JSON.parse(text));
  expect(receipt).toMatchObject({ job_id: body.job, operation: "generate", seed: 7, requested: { width: 832, height: 480, frames: 121 }, delivered_is: "native" });
  expect(receipt.prompt).toEqual({ bytes: prompt.length, sha256: sha256Hex(prompt) });
  expect(receipt.inputs).toEqual([{ role: "start", sha256: sha256Hex(PNG), bytes: PNG.length }]);
  expect(receipt.phases.length).toBeGreaterThan(0);
  expect(text).not.toContain("zebra");
  // Rule 6a: no status answer, job record, event or log line shows the text, the file's contents or any hash from the receipt.
  const status = JSON.stringify(await (await get(`/v1/videos/generations/${body.job}`)).json());
  const everywhere = [status, JSON.stringify(getJob(body.job)), JSON.stringify(listJobs()), existsSync(join(logsDir, "stack.log")) ? readFileSync(join(logsDir, "stack.log"), "utf8") : ""].join("\n");
  for (const secret of ["zebra", receipt.prompt.sha256, receipt.inputs[0]!.sha256, "sha256", "peak_memory_bytes"]) expect(everywhere).not.toContain(secret);
});

test("typed inputs from the generic door reach the receipt as a role and a hash, and the clip is made exactly as before (VF-ROLES-01)", async () => {
  videoGen.useDeps(scripted());
  const hash = sha256Hex(PNG);
  const { job } = await (await post({ prompt: "a boat", roles: [{ role: "identity", sha256: hash, bytes: PNG.length }], timeout_ms: 5000 })).json() as { job: string };
  const receipt = StackVideoReceipt.parse(JSON.parse(readFileSync(join(resultsRoot(), job, "receipt.json"), "utf8")));
  expect(receipt.inputs).toEqual([{ role: "identity", sha256: hash, bytes: PNG.length }]);
  expect(requests[0]).toMatchObject({ image: null });   // nothing acts on the role
  expect((await post({ prompt: "a boat", roles: [{ role: "start", sha256: hash, bytes: 1 }] })).status).toBe(400);
});

test("the receipt route answers 404 for a clip that is gone, a made-before-receipts result and a bad id, and deleting the clip deletes its receipt", async () => {
  videoGen.useDeps(scripted());
  const { job } = await (await post({ prompt: "a boat", timeout_ms: 5000 })).json() as { job: string };
  expect((await get(`/v1/videos/generations/${job}/receipt.json`)).status).toBe(200);
  rmSync(join(resultsRoot(), job, "receipt.json"));
  expect((await get(`/v1/videos/generations/${job}/receipt.json`)).status).toBe(404);
  expect((await get(`/v1/videos/generations/not-a-job/receipt.json`)).status).toBe(404);
  expect((await app.request(`/v1/videos/generations/${job}`, { method: "DELETE" })).status).toBe(200);
  expect(existsSync(join(resultsRoot(), job))).toBe(false);
});

test("a stashed clip is taken once", () => {
  stashClip("t", { prompt: "p", negativePrompt: null, image: null, width: 1, height: 1, frames: 1, seed: 1, loras: [], loraIds: [] });
  expect(unstashClip("t")?.prompt).toBe("p");
  expect(unstashClip("t")).toBeNull();
});

// ---- state, pins and plans ----

test("the role state and the status route say what is installed and what a clip may be", async () => {
  videoGen.useDeps(scripted());
  const status = await (await get("/stack/v1/video")).json() as { video: Record<string, any> };
  expect(status.video).toMatchObject({ available: true, tier: "p128", audio: false, loras_supported: true, state: "needs-setup" });
  expect(status.video.limits).toMatchObject({ max_seconds: 5, max_frames: 121, default_size: "832x480", fps: 24 });
  expect(status.video.reference_images.uploaded).toBe(true);
  expect(status.video.install.models.map((model: { id: string }) => model.id)).toEqual([STACK_VIDEO_MODEL.id, STACK_VIDEO_TOKENIZER.id]);
  const roles = await (await get("/stack/v1/roles")).json() as { roles: Array<{ id: string; state: { state: string }; endpoints: string[] }> };
  const video = roles.roles.find((role) => role.id === "video")!;
  expect(video.endpoints).toEqual(["/v1/videos/generations"]);
  expect(video.state.state).toBe("installed");
  __setGovernorTuningForTestsOnly({ tier: "p32" });
  const off = await (await get("/stack/v1/video")).json() as { video: Record<string, any> };
  expect(off.video).toMatchObject({ available: false, state: "off", code: "not_available_on_this_computer" });
  expect(off.video.limits.max_seconds).toBe(0);
});

test("the pins are exact: revisions, hashes, file lists that add up, Apache-2.0, a tokenizer component, and the engine pin and requirements are hashed", async () => {
  for (const pin of [STACK_VIDEO_MODEL, STACK_VIDEO_TOKENIZER]) {
    expect(pin.role).toBe("video");
    expect(pin.engine).toBe("video-gen");
    expect(pin.license).toBe("Apache-2.0");
    expect(pin.revision).toMatch(/^[0-9a-f]{40}$/);
    const files = pin.download!.files!;
    expect(files.length).toBeGreaterThan(0);
    expect(files.reduce((sum, file) => sum + file.bytes, 0)).toBe(pin.download!.approx_bytes);
    for (const file of files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(files.find((file) => pin.download!.url.endsWith(`/${file.path}`))!.sha256).toBe(pin.download!.sha256);
    expect(STACK_MODELS).toContain(pin);
  }
  expect(STACK_VIDEO_MODEL.download!.files!.map((file) => file.path)).toEqual(["model.safetensors", "t5_encoder.safetensors", "vae.safetensors", "config.json"]);
  expect(STACK_VIDEO_TOKENIZER.component).toBe("tokenizer");
  expect(STACK_VIDEO_MODEL.measured!.footprintBytes).toBe(44_088_747_800);
  const engine = ENGINE_BINARIES.find((pin) => pin.name === "video-gen")!;
  expect(engine.archive.url).toContain("87db56a51758fefb748a359b90a5283bb8ba4837");
  expect(engine.archive.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(MANAGED_RUNTIMES.find((runtime) => runtime.name === "video-gen")!.version).toBe(engine.tag);
  const text = await Bun.file(videoRequirementsFileFor("darwin", "arm64")!).text();
  expect(text).toContain("mlx==0.32.4");
  expect(text).toContain("--hash=sha256:");
  expect(/^torch==/m.test(text)).toBe(false);
  expect(videoRequirementsFileFor("linux", "x64")).toBeNull();
  const p64 = PROFILE_TIERS.find((tier) => tier.id === "p64")!;
  const p32 = PROFILE_TIERS.find((tier) => tier.id === "p32")!;
  expect(p64.onDemand).not.toContain("video");
  expect(p64.notAvailable).toContain("video");
  expect(PROFILE_TIERS.find((tier) => tier.id === "p128")!.onDemand).toContain("video");
  expect(p32.notAvailable).toContain("video");
  expect(PROFILE_TIERS.find((tier) => tier.id === "p16")!.notAvailable).toContain("video");
});

test("the worker always passes aggressive tiling, three steps and no guidance (any other tiling peaks near 112 GB)", async () => {
  const source = await Bun.file(join(import.meta.dir, "../src/video/video_worker.py")).text();
  expect(source).toContain('tiling="aggressive"');
  expect(source).toContain("guide_scale=1.0");
  expect(source).toContain("steps=len(sigmas) - 1");
  expect(source).toContain('os.environ.setdefault("HF_HUB_OFFLINE", "1")');
});

test("video worker emits a pooled linear latent preview from the DMD step callback every two steps", async () => {
  const source = await Bun.file(join(import.meta.dir, "../src/video/video_worker.py")).text();
  expect(source).toContain("def linear_latent_preview(");
  expect(source).toContain("STEP_PREVIEW_SIDE = 256");
  expect(source).toContain("PREVIEW_EVERY_STEPS = 2");
  expect(source).toContain("step % PREVIEW_EVERY_STEPS == 0 or step == len(self._sigmas) - 1");
  expect(source).toContain('"kind": "linear_latent"');
  // This route is intentionally independent of the VAE: a step image is a
  // fixed RGB projection of pooled x0 and remains available during denoising.
  const preview = source.slice(source.indexOf("def linear_latent_preview("), source.indexOf("def emit("));
  expect(preview).toContain("values.reshape");
  expect(preview).toContain("np.moveaxis(values[:3]");
  expect(preview).not.toContain("vae");
});

// The real worker's request checks (no model needed), only where a prepared environment is named.
const python = process.env.VIDEO_GEN_PYTHON;
test.skipIf(!python)("the real worker refuses a clip above the limits and a model that is not installed, and stays up", async () => {
  const script = join(import.meta.dir, "../src/video/video_worker.py");
  const child = Bun.spawn([python!, "-s", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, PYTHONPATH: process.env.VIDEO_GEN_SRC ?? "", HF_HUB_OFFLINE: "1" } });
  const worker = workerHandle(child as never);
  const base = { op: "generate", model_dir: "/nonexistent", tokenizer_dir: "/nonexistent", prompt: "x", negative_prompt: null, image: null, seed: 1, loras: [], output: "/tmp/never.mp4", poster: "/tmp/never.jpg" };
  const big = await worker.send({ id: "1", ...base, width: 1280, height: 704, num_frames: 121 } as WorkerRequest, { deadlineMs: 60_000, onEvent: () => {} });
  expect(big).toMatchObject({ ok: false, code: "bad_request" });
  const frames = await worker.send({ id: "2", ...base, width: 832, height: 480, num_frames: 120 } as WorkerRequest, { deadlineMs: 60_000, onEvent: () => {} });
  expect(frames).toMatchObject({ ok: false, code: "bad_request" });
  const missing = await worker.send({ id: "3", ...base, width: 832, height: 480, num_frames: 121 } as WorkerRequest, { deadlineMs: 60_000, onEvent: () => {} });
  expect(missing).toMatchObject({ ok: false, code: "model_missing" });
  worker.kill();
});

// ---- GENPREVIEW-01: stages, ETA and the first-frame preview ----

type Live = { state: string; phase: string; progress: number; progress_fraction: number | null; stage: string | null; stage_label: string | null; step: number | null; steps: number | null; eta_seconds: number | null; preview_url: string | null; data: unknown[] };
const live = async (job: string) => await (await get(`/v1/videos/generations/${job}`)).json() as Live;
const stageEvent = (request: WorkerRequest, stage: string, n?: number, of?: number): WorkerEvent => ({ id: request.id, event: "stage", stage, ...(n !== undefined ? { n, of } : {}) });

test("a running clip reports its stage in words, a fraction that only rises, and an ETA; the first-frame preview appears when the motion is done and is gone when the clip ends", async () => {
  __resetGenHistoryForTests();
  let release!: (reply: WorkerReply) => void;
  const gate = new Promise<WorkerReply>((resolve) => { release = resolve; });
  videoGen.useDeps(scripted((request, emit) => {
    emit(stageEvent(request, "load_text")); emit(stageEvent(request, "plan")); emit(stageEvent(request, "load_model"));
    emit(stageEvent(request, "motion", 1, 3));
    return gate.then((reply) => reply);
  }));
  const { job } = await (await post({ prompt: "waves", timeout_ms: 20 })).json() as { job: string };
  await Bun.sleep(40);
  const motion = await live(job);
  expect(motion).toMatchObject({ state: "running", stage: "motion", stage_label: "Making the motion, step 2 of 3", step: 1, steps: 3, preview_url: null });
  expect(motion.eta_seconds).toBeGreaterThan(60);
  expect(motion.progress_fraction!).toBeGreaterThan(0.05);
  expect(motion.progress).toBe(Math.round(motion.progress_fraction! * 100));
  expect((await get(`/v1/videos/generations/${job}/preview.jpg`)).status).toBe(404);
  // the worker draws the first frame, then starts the tiled decode
  const asked = requests[0]!.preview!;
  expect(asked).toContain(`${job}`);
  writeFileSync(asked, "FIRSTFRAME");
  const tracker = (await import("@/video/jobs")).videoTracker(job)!;
  tracker.enter("frames", 3, 12);
  tracker.setPreview(null, null);
  const decoding = await live(job);
  expect(decoding).toMatchObject({ stage: "frames", stage_label: "Putting the frames together, 4 of 12" });
  expect(decoding.progress_fraction!).toBeGreaterThan(motion.progress_fraction!);
  expect(decoding.preview_url).toMatch(/preview\.jpg\?v=1$/);
  const served = await get(decoding.preview_url!);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/jpeg");
  expect(await served.text()).toBe("FIRSTFRAME");
  release(okReply(requests[0]!));
  await Bun.sleep(80);
  const done = await live(job);
  expect(done).toMatchObject({ state: "done", stage: null, preview_url: null, eta_seconds: null });
  expect((await get(`/v1/videos/generations/${job}/preview.jpg`)).status).toBe(404);
  expect(existsSync(workDir(job))).toBe(false);
});

test("preview false asks the worker for no preview; a worker that only sends phase events keeps the old percent", async () => {
  videoGen.useDeps(scripted((request, emit) => { emit({ id: request.id, event: "phase", phase: "decoding", percent: 50 }); return new Promise<WorkerReply>(() => {}); }));
  const { job } = await (await post({ prompt: "x", preview: false, timeout_ms: 20 })).json() as { job: string };
  await Bun.sleep(40);
  expect(requests[0]!.preview).toBeUndefined();
  const status = await live(job);
  expect(status).toMatchObject({ phase: "decoding", stage: null, stage_label: null, progress_fraction: null, eta_seconds: null, preview_url: null });
  expect(status.progress).toBe(overallPercent("decoding", 50));
});

test("cancel in each stage stops the worker, removes the work folder and its preview, and clears the live fields", async () => {
  for (const stage of ["load_text", "plan", "load_model", "motion", "frames", "save"]) {
    killed = 0; requests.length = 0;
    videoGen.useDeps(scripted((request, emit) => { emit(stageEvent(request, stage)); writeFileSync(request.preview!, "P"); return new Promise<WorkerReply>(() => {}); }));
    const { job } = await (await post({ prompt: `cancel in ${stage}`, timeout_ms: 20 })).json() as { job: string };
    await Bun.sleep(30);
    expect((await live(job)).stage).toBe(stage);
    await app.request(`/v1/videos/generations/${job}`, { method: "DELETE" });
    await Bun.sleep(30);
    expect(killed).toBe(1);
    expect(existsSync(workDir(job))).toBe(false);
    expect((await get(`/v1/videos/generations/${job}/preview.jpg`)).status).toBe(404);
    expect(await live(job)).toMatchObject({ state: "cancelled", stage: null, preview_url: null, eta_seconds: null });
  }
});

test("the tracker: a late earlier stage does not count the open stage's time twice", () => {
  __resetGenHistoryForTests();
  let at = 0;
  const tracker = new GenTracker("video", "late-plan", () => at);
  tracker.enter("motion", 0, 4);
  at = 10_000;
  tracker.enter("plan");
  at = 20_000;
  expect(tracker.finish().motion).toBe(20);
});

test("the tracker: fractions only rise, a stage that is skipped counts as done, a late earlier stage is ignored, and the ETA follows the medians of past runs", () => {
  __resetGenHistoryForTests();
  rmSync(join(dataDir, "gen-history.json"), { force: true });
  let at = 0;
  const key = historyKey("video", 832, 480, 121);
  const tracker = new GenTracker("video", key, () => at);
  expect(tracker.snapshot()).toMatchObject({ stage: null, fraction: 0, eta_seconds: null });
  const seen: number[] = [];
  for (const [stage, n, of] of [["load_text"], ["plan"], ["load_model"], ["motion", 0, 3], ["motion", 2, 3], ["frames", 0, 12], ["frames", 6, 12], ["frames", 12, 12], ["save"]] as Array<[string, number?, number?]>) {
    tracker.enter(stage, n ?? null, of ?? null);
    at += 4000;
    seen.push(tracker.snapshot().fraction);
  }
  expect(seen).toEqual([...seen].sort((a, b) => a - b));
  tracker.enter("plan");
  expect(tracker.snapshot().stage).toBe("save");
  // the bar creeps by time inside a stage with no count, then the engine reports "0 of 60": it holds, never steps back
  const creep = new GenTracker("video", key, () => at);
  creep.enter("frames");
  at += 20_000;
  const crept = creep.snapshot();
  creep.enter("frames", 0, 60);
  expect(creep.snapshot().fraction).toBeGreaterThanOrEqual(crept.fraction);
  // and the countdown runs down with the clock instead of jumping up
  at += 5_000;
  expect(creep.snapshot().eta_seconds!).toBeLessThanOrEqual(crept.eta_seconds!);
  const total = VIDEO_STAGES.reduce((sum, stage) => sum + stage.weight, 0);
  expect(total).toBeCloseTo(1, 5);
  // with no history the total is the built-in 130 s; with three fast runs the ETA shrinks
  const fresh = new GenTracker("video", key, () => 0);
  fresh.enter("load_text");
  expect(fresh.snapshot().eta_seconds).toBeGreaterThanOrEqual(120);
  expect(fresh.snapshot().eta_seconds).toBeLessThanOrEqual(135);
  for (let i = 0; i < 3; i++) recordRun(key, { load_text: 3, plan: 1, load_model: 3, motion: 6, frames: 40, save: 2 });
  const quick = new GenTracker("video", key, () => 0);
  quick.enter("load_text");
  expect(quick.snapshot().eta_seconds!).toBeLessThan(60);
  expect(JSON.parse(readFileSync(join(dataDir, "gen-history.json"), "utf8"))[key].frames).toEqual([40, 40, 40]);
  rmSync(join(dataDir, "gen-history.json"), { force: true });
  __resetGenHistoryForTests();
});
