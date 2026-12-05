// YUE2-STACK-01: the song-with-words engine and the choice between it and the base song engine behind POST /v1/audio/music.
// Driven by scripted workers (no model, no GPU). The real worker on real weights is the bench lane: scripts/bench/yue2-song.md.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly } from "@/lib/governor";
import { __resetJobsForTests } from "@/lib/jobs";
import { STACK_MODELS, STACK_MUSIC_WHISPER, STACK_MUSIC_MODEL, STACK_MUSIC_YUE2, STACK_MUSIC_YUE2_ID } from "@/lib/modelCatalog";
import { clearModelsForTests, upsertModel } from "@/lib/modelStore";
import { registerMusicJobs } from "@/music/jobs";
import { __resetMusicProvenanceForTests } from "@/music/provenance";
import { musicGen, type MusicGenDeps, type WorkerHandle, type WorkerReply, type WorkerRequest } from "@/music/musicGen";
import { chooseSongEngine, makeLongSong, YUE2_CAN_CONTINUE, songAdmissionBytes, yue2Deps, yue2Installed, YUE2_MAX_SECONDS, YUE2_PEAK_BYTES, yueSong, plannedWorker, songGenEnvironmentReady, SONG_GEN_VERSION } from "@/music/songEngine";
import { dataDir } from "@/lib/paths";
import { partDef } from "@/lib/partDefs";
import { packFor } from "@/packs/loader";
import { MUSIC_PEAK_BYTES } from "@/music/musicGen";

const GB = 1_073_741_824;
/** The measured peak the engine is admitted at (decimal bytes): see music/songEngine.ts. */
const PEAK = 10_000_000_000;
const fakeM4a = (seed: string): Uint8Array => new TextEncoder().encode(`\u0000\u0000\u0000 ftypM4A \u0000\u0000\u0000\u0000M4A mp42isom fake-audio-${seed}`);
const base: WorkerRequest[] = [];
const words: WorkerRequest[] = [];

function scripted(into: WorkerRequest[]): MusicGenDeps {
  return {
    supported: () => true, ensureEnvironment: async () => {}, installed: () => true,
    runtime: () => ({ ckptDir: "/models/music", ffmpeg: "/bin/ffmpeg" }),
    spawn: async (): Promise<WorkerHandle> => {
      let end!: (code: number) => void;
      const exited = new Promise<number>((done) => { end = done; });
      return {
        exited, kill: () => end(143),
        send: async (request) => {
          into.push(request);
          writeFileSync(request.output, fakeM4a(request.id));
          return { id: request.id, ok: true, duration_s: request.duration_s ?? 30, seed: request.seed ?? 5, task: request.task, lrc: null, ms: 10, peak_bytes: 10_000_000_000 } satisfies WorkerReply;
        },
      };
    },
  };
}

let modelRoot = "";
function installSongModel(): void {
  modelRoot = mkdtempSync(join(tmpdir(), "yue2-model-"));
  writeFileSync(join(modelRoot, "YuE2-3B-Q8_0.gguf"), "x");
  writeFileSync(join(modelRoot, "YuE2-Vae-F32.gguf"), "x");
  const now = new Date().toISOString();
  upsertModel({ id: STACK_MUSIC_YUE2_ID, roles: ["music"], source: "catalog", provenance: {}, revision: STACK_MUSIC_YUE2.revision!, sha256: STACK_MUSIC_YUE2.download!.sha256, licence: "x", installedAt: now, verifiedAt: now, modelPath: modelRoot });
}

function clean(): void {
  musicGen.useDeps(null); yueSong.useDeps(null);
  __resetJobsForTests(); __resetGovernorForTests(); __resetMusicProvenanceForTests(); clearModelsForTests();
  rmSync(join(dataDir, "music"), { recursive: true, force: true });
  rmSync(join(dataDir, "tmp", "music"), { recursive: true, force: true });
  if (modelRoot) rmSync(modelRoot, { recursive: true, force: true });
  modelRoot = "";
}
beforeEach(() => {
  base.length = 0; words.length = 0; clean();
  __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GB, freeMemoryBytes: 90 * GB, tier: "p128" });
  registerMusicJobs();
  musicGen.useDeps(scripted(base)); yueSong.useDeps(scripted(words));
  (musicGen as unknown as { lastSuccessAt: number | null }).lastSuccessAt = null; (yueSong as unknown as { lastSuccessAt: number | null }).lastSuccessAt = null;
});
afterEach(clean);

const post = (body: Record<string, unknown>) => app.request("/v1/audio/music", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const song = { task: "text2music", caption: "folk, warm, acoustic guitar", lyrics: "[Verse]\nSaturday pancakes", duration_s: 60, timeout_ms: 5000 };
type Made = { job: string; data: Array<{ model: string; duration_s: number }> };

test("the choice: a new song with words up to 180 s goes to the song-with-words engine; everything else stays on the base engine", () => {
  const f = (over: Record<string, unknown>) => chooseSongEngine({ task: "text2music", lyrics: "[Verse]\nhello", duration_s: 60, ...over } as never, true);
  expect(f({})).toBe("words");
  expect(f({ duration_s: YUE2_MAX_SECONDS })).toBe("words");
  expect(f({ duration_s: undefined })).toBe("words");
  expect(f({ duration_s: YUE2_MAX_SECONDS + 1 })).toBe("base");
  expect(f({ instrumental: true })).toBe("base");
  expect(f({ lyrics: undefined })).toBe("base");
  expect(f({ lyrics: "   " })).toBe("base");
  for (const task of ["cover", "repaint", "extend", "edit"]) expect(f({ task })).toBe("base");
  expect(f({ op: "edit", task: "edit" })).toBe("base");
  expect(chooseSongEngine({ task: "text2music", lyrics: "[Verse]\nhello" }, false)).toBe("base");
});

test("with the model installed a song with lyrics runs on the words engine and says so; the base engine is untouched", async () => {
  installSongModel();
  expect(yue2Installed()).toBe(true);
  const response = await post({ ...song, seed: 9 });
  expect(response.status).toBe(200);
  const body = await response.json() as Made;
  expect(body.data[0]!.model).toBe(STACK_MUSIC_YUE2_ID);
  expect(body.data[0]).toMatchObject({ revision: STACK_MUSIC_YUE2.revision, licence: STACK_MUSIC_YUE2.license });
  expect(words).toHaveLength(1);
  expect(words[0]).toMatchObject({ task: "text2music", engine: "words", seed: 9, duration_s: 60, caption: song.caption, lyrics: song.lyrics, ckpt_dir: "/models/music" });
  expect(base).toHaveLength(0);
});

test("instrumental, cover, a long song and a song without the model installed all run on the base engine", async () => {
  const first = await post({ ...song });
  expect((await first.json() as Made).data[0]!.model).toBe(STACK_MUSIC_MODEL.id);
  expect(words).toHaveLength(0);
  installSongModel();
  const instrumental = await post({ ...song, lyrics: undefined, instrumental: true });
  expect((await instrumental.json() as Made).data[0]!.model).toBe(STACK_MUSIC_MODEL.id);
  const long = await post({ ...song, duration_s: 200 });
  expect((await long.json() as Made).data[0]!.model).toBe(STACK_MUSIC_MODEL.id);
  expect(words).toHaveLength(0);
  expect(base).toHaveLength(3);
  expect(base.every((request) => request.engine === undefined)).toBe(true);
});

test("a song with words and no installed song model on a computer without the base model is the usual not_installed", async () => {
  musicGen.useDeps({ ...scripted(base), installed: () => false });
  const response = await post({ ...song });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "not_installed" });
  installSongModel();
  expect((await post({ ...song })).status).toBe(200);
});

test("the words engine is admitted at its measured peak, not at the base engine's, and runs on yue2.cpp (no MLX in the worker)", () => {
  expect(YUE2_PEAK_BYTES).toBe(PEAK);
  expect(songAdmissionBytes("words", () => MUSIC_PEAK_BYTES)).toBe(PEAK);
  expect(songAdmissionBytes(undefined, () => MUSIC_PEAK_BYTES)).toBe(MUSIC_PEAK_BYTES);
  const worker = readFileSync(join(import.meta.dir, "..", "src", "music", "yue2_worker.py"), "utf8");
  expect(worker).toContain("peak memory footprint");
  expect(worker).not.toContain("set_memory_limit");
  expect(worker).not.toContain("import generate");
  expect(yue2Deps.supported()).toBe(process.platform === "darwin" && process.arch === "arm64");
  const requirements = readFileSync(join(import.meta.dir, "..", "src", "music", "song-gen.darwin-arm64.requirements.txt"), "utf8");
  expect(requirements).toContain("mlx-whisper==0.4.3");
  expect(requirements).toMatch(/^cmake==3\.31\.10 \\\n    --hash=sha256:[0-9a-f]{64}$/m);
  expect(requirements).not.toMatch(/^torch==/m);
  expect(SONG_GEN_VERSION).toBe("1.1.0");
  expect(songGenEnvironmentReady()).toBe(false);
});

test("each song gets its plan from the pack: a private request file with the words, a command line without them, and the hint only for a heavy caption; the folder is gone after", async () => {
  const seen: WorkerRequest[] = [];
  let during: { requestFile: string; text: string } | null = null;
  const inner: WorkerHandle = {
    exited: new Promise<number>(() => {}), kill: () => {},
    send: async (request) => {
      seen.push(request);
      const requestFile = request.synth!.argv[request.synth!.argv.indexOf("--request") + 1]!;
      during = { requestFile, text: readFileSync(requestFile, "utf8") };
      return { id: request.id, ok: true, duration_s: 60, peak_bytes: 1 };
    },
  };
  const run = mkdtempSync(join(tmpdir(), "yue2-run-"));
  const worker = plannedWorker(inner, "/e/yue-synth", run);
  const base = { id: "j1", task: "text2music", lyrics: "[Verse]\nSaturday pancakes", duration_s: 60, output: "/o/x.m4a", ckpt_dir: "/models/YuE2-GGUF", ffmpeg: "/bin/ffmpeg" };
  const heavy = await worker.send({ ...base, caption: "thrash metal, snarling vocal", seed: 443757 }, { onEvent: () => {}, deadlineMs: 1000 });
  expect(heavy).toMatchObject({ ok: true, seed: 443757 });
  expect(JSON.parse(during!.text)).toMatchObject({ style: expect.stringContaining("palm-muted"), lyrics: "[Verse]\nSaturday pancakes", cot: "full", duration: 60, seed: 443757, output_format: "wav16" });
  expect(seen[0]!.synth!.argv.join(" ")).not.toContain("pancakes");
  expect(seen[0]!.synth!.argv).toContain("/models/YuE2-GGUF/YuE2-3B-Q8_0.gguf");
  expect(existsSync(seen[0]!.synth!.workdir)).toBe(false);
  const calm = await worker.send({ ...base, id: "j2", caption: "folk, warm, acoustic guitar" }, { onEvent: () => {}, deadlineMs: 1000 });
  expect(JSON.parse(during!.text).style).toBe("folk, warm, acoustic guitar");
  expect(Number.isInteger(calm.seed)).toBe(true);
  const refused = await worker.send({ ...base, id: "j3", caption: "" }, { onEvent: () => {}, deadlineMs: 1000 });
  expect(refused).toMatchObject({ ok: false, code: "bad_request" });
  expect(seen).toHaveLength(2);
  rmSync(run, { recursive: true, force: true });
});

test("the pin is exact: one commit, both files hashed, sizes add up, in the music group", () => {
  expect(STACK_MUSIC_YUE2.revision).toMatch(/^[0-9a-f]{40}$/);
  expect(STACK_MUSIC_YUE2.repo).toBe("Serveurperso/YuE2-GGUF");
  const files = STACK_MUSIC_YUE2.download!.files!;
  expect(files.map((file) => file.path)).toEqual(["YuE2-3B-Q8_0.gguf", "YuE2-Vae-F32.gguf"]);
  expect(files.map((file) => file.sha256)).toEqual(["41121ce97786d7795a325bcf123ca196956c03bb252c9e75384cfc1f2fc19e6b", "93e49dfb1970e89ad64cacb17cf13b5d05f6bb30ef7ed3adae3050bcb728638a"]);
  for (const file of files) { expect(file.sha256).toMatch(/^[0-9a-f]{64}$/); expect(file.bytes).toBeGreaterThan(0); }
  expect(STACK_MUSIC_YUE2.download!.approx_bytes).toBe(files.reduce((sum, file) => sum + file.bytes, 0));
  expect(STACK_MUSIC_YUE2.download!.url).toContain(`/resolve/${STACK_MUSIC_YUE2.revision}/YuE2-3B-Q8_0.gguf`);
  expect(STACK_MODELS.map((pin) => pin.id)).toContain(STACK_MUSIC_YUE2_ID);
  expect(partDef(STACK_MUSIC_YUE2_ID)!.category).toBe("music");
  expect(packFor(STACK_MUSIC_YUE2_ID)!.pack.jobs[0]).toMatchObject({ job: "song", limits: { max_seconds: { standard: 180 } } });
});

test("GET /stack/v1/music names the song model, what it is used for and what is left to install", async () => {
  const before = await (await app.request("/stack/v1/music")).json() as { music: { song_model: Record<string, unknown>; install: { models: Array<{ id: string }> } } };
  expect(before.music.song_model).toMatchObject({ id: STACK_MUSIC_YUE2_ID, installed: false, max_seconds: 180, used_for: "new songs with words", peak_gb: PEAK / 1e9, memory_limit_gb: PEAK / 1e9 });
  expect(before.music.song_model.remaining_bytes).toBe(STACK_MUSIC_YUE2.download!.approx_bytes);
  expect(before.music.install.models.map((model) => model.id)).toContain(STACK_MUSIC_YUE2_ID);
});

test("regression: the sung-word checker's config.json pin is the measured hash (a wrong hash made every fresh install of it fail, 2026-12-04)", () => {
  const config = STACK_MUSIC_WHISPER.download!.files!.find((file) => file.path === "config.json")!;
  expect(config.sha256).toBe("b34fc29e4e11e0a25e812775dd67f4dd16fc2c8eb43d28ae25ff7d660ecb6379");
  expect(config.bytes).toBe(268);
});

test("a computer with only the song model installed still has music: the role and the status route are not 'not installed'", async () => {
  musicGen.useDeps({ ...scripted(base), installed: () => false });
  yueSong.useDeps({ ...scripted(words), installed: () => false });
  const none = await (await app.request("/stack/v1/music")).json() as { music: { state: string } };
  expect(none.music.state).toBe("not-installed");
  yueSong.useDeps({ ...scripted(words), installed: () => true });
  const only = await (await app.request("/stack/v1/music")).json() as { music: { state: string } };
  expect(only.music.state).toBe("needs-setup");
  expect(await post({ ...song })).toBeDefined();
  const roles = await (await app.request("/stack/v1/roles")).json() as { roles: Array<{ id: string; state: { state: string } }> };
  expect(roles.roles.find((role) => role.id === "music")!.state.state).not.toBe("notInstalled");
});

test("after a good song the unloaded engine reads idle and the music role reads ready, not needs-setup", async () => {
  musicGen.useDeps({ ...scripted(base), installed: () => false });
  yueSong.useDeps({ ...scripted(words), installed: () => true });
  const cold = await (await app.request("/stack/v1/music")).json() as { music: { state: string } };
  expect(cold.music.state).toBe("needs-setup");
  (yueSong as unknown as { lastSuccessAt: number | null }).lastSuccessAt = Date.now();
  const warm = await (await app.request("/stack/v1/music")).json() as { music: { state: string } };
  expect(warm.music.state).toBe("idle");
  const roles = await (await app.request("/stack/v1/roles")).json() as { roles: Array<{ id: string; state: { state: string } }> };
  expect(roles.roles.find((role) => role.id === "music")!.state.state).toBe("ready");
  (yueSong as unknown as { lastSuccessAt: number | null }).lastSuccessAt = null;
});

describe("R12e-b: a song longer than the engine ceiling is made in overlapping segments joined by songJoin", () => {
  const rate = 1000;
  const tone = (seconds: number) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.5 * Math.sin(i / 20));

  test("with an engine that can continue, each segment after the first is handed the tail of the one before and the join has clean seams", async () => {
    const calls: Array<{ seconds: number; tail: number | null }> = [];
    const result = await makeLongSong(300, { ceiling: 120, overlap: 4, sampleRate: rate, canContinue: true, run: async (segment) => {
      calls.push({ seconds: segment.seconds, tail: segment.tail ? segment.tail.length / rate : null });
      return tone(segment.seconds);
    } });
    expect(calls.length).toBe(3);
    expect(calls[0]!.tail).toBeNull();
    expect(calls[1]!.tail).toBe(4);
    expect(calls.every((call) => call.seconds <= 120)).toBe(true);
    expect(Math.abs(result.samples.length / rate - 300)).toBeLessThan(1);
    expect(result.seams.length).toBe(2);
    expect(result.seams.every((seam) => seam.ok)).toBe(true);
  });

  test("an engine that cannot continue refuses a long song in one plain sentence instead of joining separate songs", async () => {
    await expect(makeLongSong(300, { ceiling: 120, overlap: 4, sampleRate: rate, canContinue: false, run: async () => tone(10) })).rejects.toThrow(/cannot continue/i);
  });

  test("a song that fits is one segment and needs no continuation", async () => {
    const result = await makeLongSong(90, { ceiling: 120, overlap: 4, sampleRate: rate, canContinue: false, run: async (segment) => tone(segment.seconds) });
    expect(result.seams).toEqual([]);
  });

  test("today the engine has no continuation, so a song past the ceiling still goes to the base engine", () => {
    expect(YUE2_CAN_CONTINUE).toBe(false);
    expect(chooseSongEngine({ task: "text2music", lyrics: "la", duration_s: YUE2_MAX_SECONDS + 30 }, true)).toBe("base");
    expect(chooseSongEngine({ task: "text2music", lyrics: "la", duration_s: YUE2_MAX_SECONDS + 30 }, true, true)).toBe("words");
  });
});
