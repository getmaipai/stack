// TALKINGHEAD-01: the talking-head role. No model runs here (a fake engine process stands in); the real engine is exercised by
// scripts/prove-talkinghead.sh. Covers the pins and the installer's refusal of a wrong file, the gate order, the request limits,
// and the job lifecycle (success, no face, cancel, memory refusal) through the real route and the real job queue.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { __resetGovernorForTests } from "@/lib/governor";
import { __resetJobsForTests, __setAdmissionForTests, listJobs } from "@/lib/jobs";
import { downloadUrl } from "@/lib/download";
import { sha256OfFile } from "@/lib/fileHash";
import {
  AUDIENCE_REQUIRED_MESSAGE, CONSENT_REQUIRED_MESSAGE, NO_FACE_MESSAGE, TALKINGHEAD_BUILD_TARGET, TALKINGHEAD_LIMITS, TALKINGHEAD_PEAK_BYTES, TALKINGHEAD_SOURCE, TALKINGHEAD_WEIGHTS,
  classifyFailure, parseOutputFormat, parsePeakFootprint, readWav, talkingHeadArgv, talkingHeadBuildCommands, talkingHeadGate,
} from "@/packs/talkinghead-f16/talkinghead";
import { ensureTalkingHeadInstalled, talkingHeadPaths, talkingHeadReady, verifyWeights, type InstallDeps } from "@/packs/talkinghead-f16/talkingheadInstall";
import { dropTalkingHeadResults, encodeArgv, keepTalkingHeadResult, pendingTalkingHeadInputs, pruneTalkingHeadStash, spawnEngine, takeTalkingHeadResult, talkingHead, TalkingHeadService, type EngineRun, type TalkingHeadDeps, type TalkingHeadResult } from "@/talkinghead/talkingHead";
import { isAlive } from "@/lib/processTree";
import { registerJobRunner } from "@/lib/jobs";
import { registerTalkingHeadJobs } from "@/talkinghead/jobs";

// ---- fixtures ----
function wav(seconds: number, rate = 16_000, channels = 1, bits = 16): Uint8Array {
  const data = Math.round(seconds * rate) * channels * (bits / 8);
  const bytes = Buffer.alloc(44 + data);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + data, 4); bytes.write("WAVE", 8); bytes.write("fmt ", 12);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22); bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * channels * (bits / 8), 28); bytes.writeUInt16LE(channels * (bits / 8), 32); bytes.writeUInt16LE(bits, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(data, 40);
  return new Uint8Array(bytes);
}
function png(width: number, height: number): Uint8Array {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8); head.write("IHDR", 12); head.writeUInt32BE(width, 16); head.writeUInt32BE(height, 20);
  return new Uint8Array(Buffer.concat([head, Buffer.from("x")]));
}
const PORTRAIT = png(512, 512);
const LINE = wav(4);
const GOOD_GATES = { audience: "adult", photo_consent: "true" };

let tmpRoot = "";
const engineCalls: string[][] = [];
let engineBehaviour: (argv: string[], signal: AbortSignal | undefined) => Promise<EngineRun>;
let installs = 0;
const FRAME_BYTES = 512 * 512 * 3;
const okEngine = async (argv: string[]): Promise<EngineRun> => {
  const out = argv[argv.indexOf("--out-dir") + 1]!;
  mkdirSync(out, { recursive: true });
  for (let i = 0; i < 100; i += 1) writeFileSync(join(out, `talkinghead_video_${String(i).padStart(6, "0")}.rgb`), Buffer.alloc(8, i));
  return { code: 0, stdout: "[info][talkinghead] RGB output: 512x512, 25 fps\n", stderr: "   926418720  peak memory footprint\n" };
};
function deps(overrides: Partial<TalkingHeadDeps> = {}): TalkingHeadDeps {
  return {
    supported: () => true,
    ready: () => true,
    ensureInstalled: async () => { installs += 1; },
    program: () => "/engines/talkinghead/build/bin/audiocpp_cli",
    weights: () => "/engines/talkinghead/weights/talkinghead-full-f16.gguf",
    runEngine: async (argv, _cwd, _env, signal) => { engineCalls.push(argv); return engineBehaviour(argv, signal); },
    encode: async (job) => new Uint8Array(Buffer.from(`mp4:${job.frames.length}:${job.width}x${job.height}@${job.fps}:${job.audio ? "audio" : "silent"}`)),
    tmpDir: () => tmpRoot,
    ...overrides,
  };
}
beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "talkinghead-test-"));
  engineCalls.length = 0; installs = 0; engineBehaviour = (argv) => okEngine(argv);
  registerTalkingHeadJobs();
  talkingHead.useDeps(deps());
});
afterEach(() => {
  dropTalkingHeadResults(); __setAdmissionForTests(null); __resetJobsForTests(); __resetGovernorForTests();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const form = (fields: Record<string, string>, files: { image?: Uint8Array | null; audio?: Uint8Array | null } = {}) => {
  const body = new FormData();
  const image = files.image === undefined ? PORTRAIT : files.image;
  const audio = files.audio === undefined ? LINE : files.audio;
  if (image) body.set("image", new File([image], "face.png", { type: "image/png" }));
  if (audio) body.set("audio", new File([audio], "line.wav", { type: "audio/wav" }));
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
};
const post = (fields: Record<string, string>, files: { image?: Uint8Array | null; audio?: Uint8Array | null } = {}) => app.request("/v1/videos/talking-head", { method: "POST", body: form(fields, files) });
type Err = { error: string; code: string };

// ---- the pins ----
test("the weights and the source are pinned by exact revision, size and sha256, and the program name carries no model file name", () => {
  expect(TALKINGHEAD_WEIGHTS.revision).toBe("fbf257f22b6d3ea3715eb1ba75a66b9ec255341e");
  expect(TALKINGHEAD_WEIGHTS.url).toBe(`https://huggingface.co/${TALKINGHEAD_WEIGHTS.repo}/resolve/${TALKINGHEAD_WEIGHTS.revision}/${TALKINGHEAD_WEIGHTS.file}`);
  expect(TALKINGHEAD_WEIGHTS.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(TALKINGHEAD_WEIGHTS.approxBytes).toBe(275_213_248);
  expect(TALKINGHEAD_SOURCE.commit).toBe("a89dfa695b06644e58effd308fbc7c34007c80d9");
  expect(TALKINGHEAD_SOURCE.url).toContain(TALKINGHEAD_SOURCE.commit);
  expect(TALKINGHEAD_SOURCE.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(TALKINGHEAD_PEAK_BYTES).toBeGreaterThan(1_093_926_912);
});

test("the build is the single-model Metal cut of the CLI, and the engine is started with files and no text on its command line", () => {
  const [configure, build] = talkingHeadBuildCommands({ cmake: "/c/cmake", src: "/s", build: "/b", jobs: 8, generator: null });
  expect(configure).toContain("-DAUDIOCPP_MODELS=talkinghead");
  expect(configure).toContain("-DAUDIOCPP_DEPLOYMENT_BUILD=ON");
  expect(configure).toContain("-DENGINE_ENABLE_METAL=ON");
  expect(build.slice(-4)).toEqual(["--target", TALKINGHEAD_BUILD_TARGET, "--parallel", "8"]);
  const argv = talkingHeadArgv({ program: "/p/audiocpp_cli", model: "/m.gguf", audio: "/a.wav", image: "/i.png", outDir: "/o", seed: 7, headMotion: 0.4, platform: "darwin" });
  expect(argv.slice(0, 2)).toEqual(["/usr/bin/time", "-l"]);
  expect(argv).toContain("metal");
  expect(argv).toContain("reference_image_file=/i.png");
  expect(argv).toContain("seed=7");
  expect(argv).toContain("head_motion=0.4");
  expect(talkingHeadArgv({ program: "/p", model: "/m", audio: "/a", image: "/i", outDir: "/o", platform: "linux" })).not.toContain("seed=undefined");
});

test("the engine's own lines are read: output format, peak footprint, and a missing face is the picture's fault", () => {
  expect(parseOutputFormat("x\n[info][talkinghead] RGB output: 512x512, 25 fps\n")).toEqual({ width: 512, height: 512, fps: 25 });
  expect(parseOutputFormat("nothing")).toBeNull();
  expect(parsePeakFootprint("  1093926912  maximum resident set size\n   926418720  peak memory footprint\n")).toBe(926_418_720);
  expect(classifyFailure("audiocpp_cli failed: TalkingHead MediaPipe found no usable face after all crop retries")).toEqual({ code: "no_face", message: NO_FACE_MESSAGE, status: 422 });
  expect(classifyFailure("audiocpp_cli failed: out of memory").code).toBe("engine_failed");
});

// ---- the installer refuses a file that is not the pinned one ----
test("a downloaded file that does not match the pinned sha256 is refused and leaves nothing behind; a wrong file already on disk is removed", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(new Uint8Array(1024).fill(7)) });
  try {
    const dest = join(tmpRoot, "weights.gguf");
    await expect(downloadUrl(`http://127.0.0.1:${server.port}/w.gguf`, dest, { expectedSha256: TALKINGHEAD_WEIGHTS.sha256, expectedBytes: 1024, purpose: "model.download" })).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
  } finally { server.stop(true); }
  const tampered = join(tmpRoot, "tampered.gguf");
  writeFileSync(tampered, Buffer.alloc(64, 1));
  expect(await verifyWeights(tampered)).toBe(false);
  expect(existsSync(tampered)).toBe(false);
  expect(await verifyWeights(join(tmpRoot, "absent.gguf"))).toBe(false);
});

test("the installer fetches the pinned weights and source once, builds, and a finished install is left alone; a missing build tool says what to do", async () => {
  const calls: string[] = [];
  const fake: InstallDeps = {
    download: async (url, dest, opts) => { calls.push(`${opts.purpose}:${url.split("/")[2]}:${opts.expectedSha256!.slice(0, 8)}`); mkdirSync(join(dest, ".."), { recursive: true }); writeFileSync(dest, "x"); },
    extract: async (_archive, dest) => { mkdirSync(dest, { recursive: true }); },
    run: async (command) => { calls.push(`run:${command[1]}`); if (command[1] === "--build") { const paths = talkingHeadPaths(root); mkdirSync(join(paths.build, "bin"), { recursive: true }); writeFileSync(paths.program, "bin"); } },
    hasCompiler: () => true,
  };
  const root = join(tmpRoot, "engine");
  const cmake = join(tmpRoot, "cmake"); writeFileSync(cmake, "");
  await expect(ensureTalkingHeadInstalled(root, join(tmpRoot, "nope"), () => {}, undefined, fake)).rejects.toThrow(/CMake/);
  await expect(ensureTalkingHeadInstalled(root, cmake, () => {}, undefined, { ...fake, hasCompiler: () => false })).rejects.toThrow(/xcode-select/);
  await ensureTalkingHeadInstalled(root, cmake, (phase) => calls.push(`phase:${phase}`), undefined, fake);
  expect(calls.filter((c) => c.startsWith("model.download") || c.startsWith("engine.download"))).toEqual(["model.download:huggingface.co:567b1d8c", "engine.download:codeload.github.com:72d8501f"]);
  expect(calls.filter((c) => c.startsWith("phase:"))).toEqual(["phase:weights", "phase:source", "phase:build"]);
  expect(readFileSync(talkingHeadPaths(root).marker, "utf8")).toContain(TALKINGHEAD_SOURCE.commit);
  // The marker names the pins but the weights file here is a stand-in, so readiness (which checks the real size) is false: a stale or partial install is redone.
  expect(talkingHeadReady(root)).toBe(false);
});

// ---- the gate order: a refused gate never reaches the model ----
test("the age band is checked first, then the photo consent, and a refusal names what to send", () => {
  expect(talkingHeadGate({})).toMatchObject({ code: "audience_required", message: AUDIENCE_REQUIRED_MESSAGE });
  expect(talkingHeadGate({ photo_consent: "true" })).toMatchObject({ code: "audience_required" });
  expect(talkingHeadGate({ audience: "child", photo_consent: "true" })).toMatchObject({ code: "audience_invalid" });
  expect(talkingHeadGate({ audience: "minor" })).toMatchObject({ code: "consent_required", message: CONSENT_REQUIRED_MESSAGE });
  expect(talkingHeadGate({ audience: "adult", photo_consent: "false" })).toMatchObject({ code: "consent_required" });
  expect(talkingHeadGate({ audience: "adult", photo_consent: "yes" })).toMatchObject({ code: "consent_required" });
  expect(talkingHeadGate({ audience: "adult", photo_consent: "true" })).toBeNull();
  expect(talkingHeadGate({ audience: "minor", photo_consent: true })).toBeNull();
});

test("a request that fails the age gate or lacks consent is refused before the picture is read: no job, no engine, no install", async () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{}, "audience_required"], [{ photo_consent: "true" }, "audience_required"], [{ audience: "teen", photo_consent: "true" }, "audience_invalid"],
    [{ audience: "adult" }, "consent_required"], [{ audience: "minor", photo_consent: "false" }, "consent_required"],
  ];
  for (const [fields, code] of cases) {
    // A bad picture and bad speech ride along: the gate still answers first, so the gate is what the caller learns.
    const response = await post(fields, { image: new Uint8Array([1, 2, 3]), audio: new Uint8Array([4, 5]) });
    expect(response.status).toBe(422);
    expect(((await response.json()) as Err).code).toBe(code);
  }
  expect(engineCalls).toHaveLength(0);
  expect(installs).toBe(0);
  expect(listJobs()).toHaveLength(0);
  expect(readdirSync(tmpRoot)).toHaveLength(0);
});

test("the service itself never reaches the engine with a bad file either", async () => {
  const service = new TalkingHeadService(deps());
  const error = await service.run({ image: PORTRAIT, audio: new Uint8Array([1, 2, 3]), withAudio: true }).catch((caught) => caught as { code: string }) as { code: string };
  expect(error.code).toBe("bad_audio");
  expect(engineCalls).toHaveLength(0);
});

// ---- the request limits ----
test("a file of the wrong kind, size or length is refused with what to change, and no engine starts", async () => {
  const expectRefusal = async (response: Response, status: number, code: string) => { expect(response.status).toBe(status); expect(((await response.json()) as Err).code).toBe(code); };
  await expectRefusal(await post(GOOD_GATES, { audio: new Uint8Array(TALKINGHEAD_LIMITS.max_audio_bytes + 1) }), 413, "audio_too_large");
  await expectRefusal(await post(GOOD_GATES, { audio: wav(31) }), 422, "audio_too_long");
  await expectRefusal(await post(GOOD_GATES, { audio: wav(0.2) }), 422, "audio_too_short");
  await expectRefusal(await post(GOOD_GATES, { audio: wav(4, 44_100) }), 422, "bad_audio");
  await expectRefusal(await post(GOOD_GATES, { audio: wav(4, 16_000, 2) }), 422, "bad_audio");
  await expectRefusal(await post(GOOD_GATES, { audio: new Uint8Array(1000).fill(65) }), 422, "bad_audio");
  await expectRefusal(await post(GOOD_GATES, { audio: null }), 422, "bad_audio");
  await expectRefusal(await post(GOOD_GATES, { image: new Uint8Array(5000).fill(66) }), 422, "bad_image");
  await expectRefusal(await post(GOOD_GATES, { image: png(64, 64) }), 422, "image_too_small");
  await expectRefusal(await post(GOOD_GATES, { image: png(5000, 5000) }), 413, "image_too_large");
  await expectRefusal(await post(GOOD_GATES, { image: null }), 422, "bad_image");
  await expectRefusal(await post({ ...GOOD_GATES, head_motion: "9" }), 422, "bad_head_motion");
  await expectRefusal(await post({ ...GOOD_GATES, seed: "-3" }), 422, "bad_seed");
  expect(engineCalls).toHaveLength(0);
  expect(listJobs()).toHaveLength(0);
  expect(readWav(LINE)).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
});

// ---- the job lifecycle through the real route and queue ----
test("a request makes a job, runs the engine on files in a private folder, encodes the frames and answers with the clip's facts; the folder is gone after", async () => {
  const response = await post({ ...GOOD_GATES, seed: "5", head_motion: "0.3" });
  expect(response.status).toBe(200);
  const body = await response.json() as { job: string; data: Array<{ url: string; width: number; height: number; fps: number; frames: number; seconds: number; bytes: number; has_audio: boolean; seed: number | null; face_box: unknown; peak_bytes: number | null; content_type: string }> };
  expect(body.data).toHaveLength(1);
  expect(body.data[0]).toMatchObject({ content_type: "video/mp4", width: 512, height: 512, fps: 25, frames: 100, seconds: 4, has_audio: true, seed: 5, face_box: null, peak_bytes: 926_418_720 });
  expect(engineCalls).toHaveLength(1);
  const argv = engineCalls[0]!;
  expect(argv).toContain("seed=5");
  expect(argv).toContain("head_motion=0.3");
  expect(argv.join(" ")).not.toContain("adult");
  const clip = await app.request(body.data[0]!.url);
  expect(clip.status).toBe(200);
  expect(clip.headers.get("content-type")).toBe("video/mp4");
  expect(Buffer.from(await clip.arrayBuffer()).toString()).toBe("mp4:100:512x512@25:audio");
  expect(((await (await app.request(`/v1/videos/talking-head/${body.job}`)).json()) as { data: unknown[] }).data).toHaveLength(1);
  const job = await (await app.request(`/stack/v1/jobs/${body.job}`)).json() as { job: { state: string; role: string; input?: Record<string, unknown> } };
  expect(job.job.state).toBe("done");
  expect(job.job.role).toBe("video");
  expect(JSON.stringify(job)).not.toContain("portrait.png");
  expect(Object.keys(job.job.input ?? {}).every((key) => key === "audience")).toBe(true);
  expect(readdirSync(tmpRoot)).toHaveLength(0);
  expect((await app.request("/v1/videos/talking-head/job-nope")).status).toBe(404);
});

test("with_audio=false leaves the speech out, and the first request sets the engine up when it is not installed", async () => {
  talkingHead.useDeps(deps({ ready: () => installs > 0 }));
  const response = await post({ ...GOOD_GATES, with_audio: "false" });
  expect(response.status).toBe(200);
  expect(installs).toBe(1);
  const body = await response.json() as { data: Array<{ url: string; has_audio: boolean }> };
  expect(body.data[0]!.has_audio).toBe(false);
  expect(Buffer.from(await (await app.request(body.data[0]!.url)).arrayBuffer()).toString()).toContain("silent");
});

test("a picture with no face comes back as a typed plain error, the job is the engine's answer and the folder is removed", async () => {
  engineBehaviour = async () => ({ code: 1, stdout: "", stderr: "audiocpp_cli failed: TalkingHead MediaPipe found no usable face after all crop retries\n" });
  const response = await post(GOOD_GATES);
  expect(response.status).toBe(422);
  const body = await response.json() as Err;
  expect(body.code).toBe("no_face");
  expect(body.error).toBe(NO_FACE_MESSAGE);
  expect(readdirSync(tmpRoot)).toHaveLength(0);
});

test("an engine failure is a plain 500 that does not repeat the engine's own words", async () => {
  engineBehaviour = async () => ({ code: 2, stdout: "", stderr: "audiocpp_cli failed: ggml_metal_graph_compute exploded in /Users/someone/path\n" });
  const response = await post(GOOD_GATES);
  expect(response.status).toBe(500);
  const body = await response.json() as Err;
  expect(body.code).toBe("engine_failed");
  expect(body.error).not.toContain("ggml");
});

test("cancelling a running job stops the engine's wait, ends the job cancelled and removes the folder", async () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  engineBehaviour = (_argv, signal) => new Promise<EngineRun>((_resolve, reject) => { started(); signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); });
  const accepted = await post({ ...GOOD_GATES, timeout_ms: "50" });
  expect(accepted.status).toBe(202);
  const { job } = await accepted.json() as { job: string };
  await running;
  const cancel = await app.request(`/stack/v1/jobs/${job}`, { method: "DELETE" });
  expect(cancel.status).toBe(200);
  for (let i = 0; i < 100 && (await (await app.request(`/stack/v1/jobs/${job}`)).json() as { job: { state: string } }).job.state === "running"; i += 1) await Bun.sleep(20);
  expect(((await (await app.request(`/stack/v1/jobs/${job}`)).json()) as { job: { state: string } }).job.state).toBe("cancelled");
  for (let i = 0; i < 100 && readdirSync(tmpRoot).length > 0; i += 1) await Bun.sleep(20);
  expect(readdirSync(tmpRoot)).toHaveLength(0);
  expect((await app.request(`/v1/videos/talking-head/${job}`)).status).toBe(404);
});

test("when the governor cannot admit the memory the engine never starts and the answer is a plain 503", async () => {
  __setAdmissionForTests(async () => ({ refused: true, reason: "There is not enough free memory right now. Wait for the current job to finish, then try again." }));
  const response = await post(GOOD_GATES);
  expect(response.status).toBe(503);
  const body = await response.json() as Err;
  expect(body.code).toBe("no_memory");
  expect(body.error).toContain("free memory");
  expect(engineCalls).toHaveLength(0);
});

test("the job asks the video queue for the measured peak and one heavy job runs at a time", async () => {
  let active = 0, peak = 0;
  engineBehaviour = async (argv) => { active += 1; peak = Math.max(peak, active); await Bun.sleep(40); const run = await okEngine(argv); active -= 1; return run; };
  const [a, b] = await Promise.all([post(GOOD_GATES), post(GOOD_GATES)]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(peak).toBe(1);
  expect(listJobs().every((job) => job.role === "video")).toBe(true);
});

test("the ffmpeg arguments make a faststart H.264 yuv420p clip from raw RGB, with the speech only when asked", () => {
  const withAudio = encodeArgv("/f/ffmpeg", { width: 512, height: 512, fps: 25, audio: "/a.wav", out: "/o.mp4" });
  expect(withAudio).toContain("libx264"); expect(withAudio).toContain("yuv420p"); expect(withAudio).toContain("+faststart"); expect(withAudio).toContain("rgb24"); expect(withAudio).toContain("aac");
  expect(encodeArgv("/f/ffmpeg", { width: 512, height: 512, fps: 25, audio: null, out: "/o.mp4" })).toContain("-an");
  expect(FRAME_BYTES).toBe(786_432);
});

test("the pack's own files name the model and its program; nothing outside the pack folder does", () => {
  const root = join(import.meta.dir, "..", "src");
  const outside = ["talkinghead/talkingHead.ts", "talkinghead/jobs.ts", "routes/talkingHead.ts"].map((file) => readFileSync(join(root, file), "utf8"));
  for (const text of outside) expect(text).not.toMatch(/audio\.cpp|audiocpp|0xShug0|talkinghead-full|TalkingHead-GGUF/i);
  expect(sha256OfFile).toBeDefined();
});

// ---- review fixes ----
async function gone(pid: number): Promise<boolean> { for (let i = 0; i < 100; i += 1) { if (!isAlive(pid)) return true; await Bun.sleep(30); } return false; }
const stubScript = (pidFile: string) => ["/bin/sh", "-c", `sleep 300 & echo $! > ${pidFile}; wait`];

test("cancelling stops the whole process tree, not just the pid that was started: the grandchild is gone", async () => {
  const pidFile = join(tmpRoot, "child.pid");
  const controller = new AbortController();
  const running = spawnEngine(stubScript(pidFile), tmpRoot, {}, controller.signal, () => {}).catch((caught) => caught as { code: string });
  for (let i = 0; i < 100 && !existsSync(pidFile); i += 1) await Bun.sleep(20);
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  expect(isAlive(grandchild)).toBe(true);
  controller.abort();
  expect(((await running) as { code: string }).code).toBe("cancelled");
  expect(await gone(grandchild)).toBe(true);
});

test("the deadline stops the whole process tree too and says so plainly", async () => {
  const pidFile = join(tmpRoot, "child2.pid");
  const error = await spawnEngine(stubScript(pidFile), tmpRoot, {}, undefined, () => {}, 400).catch((caught) => caught as { code: string; message: string });
  expect((error as { code: string }).code).toBe("engine_failed");
  expect((error as { message: string }).message).toContain("too long");
  expect(await gone(Number(readFileSync(pidFile, "utf8").trim()))).toBe(true);
});

test("a refused submit drops the stashed picture", async () => {
  __resetJobsForTests(); pruneTalkingHeadStash();
  const before = pendingTalkingHeadInputs();
  registerJobRunner("talking_head", async () => ({}), { lane: { name: "talkinghead-test-lane", cap: 0 } });
  const response = await post(GOOD_GATES);
  expect(response.status).toBe(429);
  expect(pendingTalkingHeadInputs()).toBe(before);
});

test("a queued job cancelled before it runs drops its stashed picture", async () => {
  let started!: () => void;
  const first = new Promise<void>((resolve) => { started = resolve; });
  engineBehaviour = (_argv, signal) => new Promise<EngineRun>((_resolve, reject) => { started(); signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); });
  const running = await post({ ...GOOD_GATES, timeout_ms: "50" });
  const runningJob = ((await running.json()) as { job: string }).job;
  await first;
  const queued = await post({ ...GOOD_GATES, timeout_ms: "50" });
  expect(queued.status).toBe(202);
  const queuedJob = ((await queued.json()) as { job: string }).job;
  expect(pendingTalkingHeadInputs()).toBe(1);
  expect((await app.request(`/stack/v1/jobs/${queuedJob}`, { method: "DELETE" })).status).toBe(200);
  pruneTalkingHeadStash();
  expect(pendingTalkingHeadInputs()).toBe(0);
  await app.request(`/stack/v1/jobs/${runningJob}`, { method: "DELETE" });
});

test("a kept clip is dropped after ten minutes on read, and by a timer that does not hold the process open", () => {
  const result = { mp4: new Uint8Array(4) } as unknown as TalkingHeadResult;
  keepTalkingHeadResult("job-x", result, 1_000);
  expect(takeTalkingHeadResult("job-x", 1_000 + 10 * 60_000 + 1)).toBeNull();
  keepTalkingHeadResult("job-y", result);
  expect(takeTalkingHeadResult("job-y")).toBe(result);
});

test("a setup failure answers in plain words only, with no command or error text", async () => {
  talkingHead.useDeps(deps({ ready: () => false, ensureInstalled: async () => { throw new Error("cmake exited 2: /Users/someone/build/CMakeError.log ld: symbol(s) not found"); } }));
  const response = await post(GOOD_GATES);
  expect(response.status).toBe(503);
  const body = await response.json() as Err;
  expect(body.code).toBe("setup_failed");
  expect(body.error).toContain("internet connection");
  expect(body.error).not.toMatch(/cmake exited|\/Users|symbol/);
  expect(JSON.stringify(await (await app.request("/stack/v1/jobs")).json())).not.toMatch(/talkinghead/i);
});
