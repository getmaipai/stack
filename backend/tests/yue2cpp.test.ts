// YUE2CPP-01 (owner decision 2026-12-04): the Stack's song-with-words runtime is yue2.cpp (GGUF Q8_0), not the MLX port.
// These tests need no model and no GPU: the caption hint, the request and argument building, the pins and the build commands are plain functions
// in the pack (packs/yue2-3b-q8-gguf/yue2cpp.ts); the worker's progress and peak-memory readers are checked through the real Python file.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  YUE2CPP_BUILD_TARGET, YUE2CPP_GGML, YUE2CPP_HEAVY_HINT, YUE2CPP_MODEL_FILES, YUE2CPP_SOURCE,
  captionWithHint, isHeavyGenre, styleOf, synthArgv, synthBuildCommands, synthRequest,
} from "@/packs/yue2-3b-q8-gguf/yue2cpp";

const THRASH = "thrash metal, snarling male vocal, double bass drums, fast tempo";

test("the heavy-genre hint is the owner's wording, appended to a heavy caption once, and never says shredding", () => {
  expect(YUE2CPP_HEAVY_HINT).toBe("overdriven electric guitar, high-gain amp, crunchy palm-muted power chords, loud live band, raw analog recording");
  expect(YUE2CPP_HEAVY_HINT.toLowerCase()).not.toContain("shred");
  expect(captionWithHint(THRASH)).toBe(`${THRASH}, ${YUE2CPP_HEAVY_HINT}`);
  expect(captionWithHint(captionWithHint(THRASH))).toBe(captionWithHint(THRASH));
  for (const heavy of ["Hard Rock anthem", "punk, fast, shouted", "melodic metalcore with screams", "grunge ballad", "heavy metal"]) expect(isHeavyGenre(heavy)).toBe(true);
  expect(isHeavyGenre(THRASH)).toBe(true);
});

test("the hint stays off every other caption, and off a caption that already describes the guitar tone", () => {
  for (const calm of ["folk, warm, acoustic guitar", "lo-fi jazz piano, rainy night", "synthpop, bright, female vocal", "metallic rain on a tin roof, ambient", "steampunk waltz"]) {
    expect(isHeavyGenre(calm)).toBe(false);
    expect(captionWithHint(calm)).toBe(calm);
  }
  const own = "thrash metal, overdriven electric guitar, snarling vocal";
  expect(captionWithHint(own)).toBe(own);
  expect(captionWithHint("hard rock, palm-muted riffs")).toBe("hard rock, palm-muted riffs");
  expect(captionWithHint("")).toBe("");
});

test("the style line is the caption (with the hint when heavy) plus tempo, key and language only when the caption does not already name them", () => {
  expect(styleOf({ caption: "folk, warm, acoustic guitar" })).toBe("folk, warm, acoustic guitar");
  expect(styleOf({ caption: "folk, warm", bpm: 96, key: "G major", language: "English" })).toBe("folk, warm, 96 BPM, G major, English");
  expect(styleOf({ caption: "folk, 96 bpm, english", bpm: 96, key: "G major", language: "English" })).toBe("folk, 96 bpm, english, G major");
  expect(styleOf({ caption: "folk", language: "unknown" })).toBe("folk");
  expect(styleOf({ caption: THRASH, bpm: 180 })).toBe(`${THRASH}, ${YUE2CPP_HEAVY_HINT}, 180 BPM`);
  expect(styleOf({ caption: "  " })).toBe("");
});

test("the yue2.cpp request carries the style, the lyrics verbatim, the full plan, the length and both seeds, and asks for a 16-bit wav", () => {
  const lyrics = "[Verse]\nSaturday pancakes\n\n[Chorus]\nSyrup on the floor\n";
  expect(synthRequest({ caption: THRASH, lyrics, duration_s: 60, seed: 443757 })).toEqual({
    style: `${THRASH}, ${YUE2CPP_HEAVY_HINT}`, lyrics, cot: "full", duration: 60, lm_seed: 443757, seed: 443757, output_format: "wav16",
  });
  const unseeded = synthRequest({ caption: "folk", lyrics, duration_s: 90 });
  expect(unseeded).toMatchObject({ duration: 90, output_format: "wav16" });
  expect(Number.isInteger(unseeded.seed)).toBe(true);
  expect(unseeded.lm_seed).toBe(unseeded.seed);
  expect(synthRequest({ caption: "folk", lyrics }).duration).toBe(60);
  expect(synthRequest({ caption: "folk", lyrics, duration_s: 500 }).duration).toBe(180);
  expect(synthRequest({ caption: "folk", lyrics, duration_s: 3 }).duration).toBe(10);
  expect(() => synthRequest({ caption: "", lyrics })).toThrow(/Describe the music/);
  expect(() => synthRequest({ caption: "folk", lyrics: "  " })).toThrow(/lyrics/);
});

test("the runner arguments: the time reader first, the built tool, both model files, the request file, the output file; no text of the song on the command line", () => {
  const argv = synthArgv({ synth: "/e/yue-synth", modelsDir: "/m/YuE2-GGUF", request: "/w/request.json", out: "/w/song.wav" });
  expect(argv).toEqual([
    "/usr/bin/time", "-l", "/e/yue-synth",
    "--model", "/m/YuE2-GGUF/YuE2-3B-Q8_0.gguf", "--vae", "/m/YuE2-GGUF/YuE2-Vae-F32.gguf",
    "--request", "/w/request.json", "--out", "/w/song.wav", "--device", "MTL0",
  ]);
  expect(synthArgv({ synth: "/e/yue-synth", modelsDir: "/m", request: "/w/r.json", out: "/w/s.wav", platform: "linux", timeTool: null })).toEqual([
    "/e/yue-synth", "--model", "/m/YuE2-3B-Q8_0.gguf", "--vae", "/m/YuE2-Vae-F32.gguf", "--request", "/w/r.json", "--out", "/w/s.wav",
  ]);
  expect(YUE2CPP_MODEL_FILES).toEqual({ backbone: "YuE2-3B-Q8_0.gguf", vae: "YuE2-Vae-F32.gguf" });
});

test("the sources are pinned to one commit each, by archive checksum, and are downloaded never vendored", () => {
  expect(YUE2CPP_SOURCE.commit).toBe("e646d5228911ae1b81ac2a261115a255848ce85f");
  expect(YUE2CPP_SOURCE.url).toBe(`https://codeload.github.com/ServeurpersoCom/yue2.cpp/tar.gz/${YUE2CPP_SOURCE.commit}`);
  expect(YUE2CPP_SOURCE.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(YUE2CPP_GGML.commit).toBe("ef4555b7aede4467a5de803b103615e0a5f30dd8");
  expect(YUE2CPP_GGML.url).toBe(`https://codeload.github.com/ServeurpersoCom/ggml/tar.gz/${YUE2CPP_GGML.commit}`);
  expect(YUE2CPP_GGML.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(YUE2CPP_BUILD_TARGET).toBe("yue-synth");
});

test("the build: configure with the pinned ggml tree, release, Metal and BLAS on, no compiler cache; build the one tool", () => {
  const [configure, build] = synthBuildCommands({ cmake: "/c/cmake", src: "/e/src", ggml: "/e/ggml", build: "/e/build", jobs: 8 });
  expect(configure).toEqual(["/c/cmake", "-S", "/e/src", "-B", "/e/build", "-DCMAKE_BUILD_TYPE=Release", "-DGGML_SOURCE_DIR=/e/ggml", "-DGGML_BLAS=ON", "-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON", "-DGGML_CCACHE=OFF"]);
  expect(build).toEqual(["/c/cmake", "--build", "/e/build", "--target", "yue-synth", "-j", "8"]);
});

test("the worker reads yue2.cpp's own log lines as stages and the time reader's footprint line as the peak", async () => {
  const script = [
    "import sys, json",
    "sys.path.insert(0, sys.argv[1])",
    "import yue2_worker as w",
    "out = []",
    "w.emit = lambda e: out.append(e)",
    "w._current['id'] = 'j'",
    "for line in ['[AR] Score 100/4096', '[AR] Score song 0: 3656 tokens', '[AR] Semantic 750/1500', '[NAR] Step 16/32, 850 ms', '[VAE] Tiled decode: 3 tiles (core=512, halo=16)', '[MP3] Wrote x', 'noise']:",
    "    w.progress_from_log(line)",
    "print(json.dumps([[e['stage'], e.get('fraction')] for e in out]))",
    "print(w.peak_from_time_output('   1234  maximum resident set size\\n 8800000000  peak memory footprint\\n'))",
    "print(w.peak_from_time_output('nothing here'))",
  ].join("\n");
  const run = Bun.spawnSync(["python3", "-I", "-c", script, join(import.meta.dir, "..", "src", "music")], { stdout: "pipe", stderr: "pipe" });
  expect(run.stderr.toString()).toBe("");
  const [stages, peak, none] = run.stdout.toString().trim().split("\n");
  const seen = JSON.parse(stages!) as Array<[string, number | null]>;
  expect(seen.map((entry) => entry[0])).toEqual(["plan", "plan", "music", "mix", "mix"]);
  expect(seen[2]![1]).toBeCloseTo(0.5, 2);
  expect(seen[3]![1]).toBeGreaterThan(0.4);
  expect(Number(peak)).toBe(8_800_000_000);
  expect(none).toBe("None");
});

// The real worker file and the real plan, with a stand-in for the tool (a script that logs the stages and writes a short wav): the stages, the peak
// memory from the time reader, the saved file and the cleaned-up folder are checked without a model.
const FFMPEG = Bun.which("ffmpeg");
test.skipIf(!FFMPEG || process.platform !== "darwin")("a song through the worker with a stand-in tool: stages in order, the peak reported, the file saved, the request folder gone", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, existsSync, rmSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { plannedWorker } = await import("@/music/songEngine");
  const { workerHandle } = await import("@/music/musicGen");
  const dir = mkdtempSync(join(tmpdir(), "yue2-fake-"));
  const tool = join(dir, "yue-synth");
  writeFileSync(tool, [
    "#!/bin/bash", 'out=""; while [ $# -gt 0 ]; do [ "$1" = "--out" ] && out="$2"; shift; done',
    'echo "[AR] Score 100/4096" >&2; echo "[AR] Score song 0: 300 tokens" >&2; echo "[AR] Semantic 500/1000" >&2; echo "[NAR] Step 8/32, 800 ms" >&2; echo "[VAE] Tiled decode: 2 tiles" >&2',
    `python3 -c "import wave,sys;w=wave.open(sys.argv[1],'wb');w.setnchannels(2);w.setsampwidth(2);w.setframerate(48000);w.writeframes(b'\\x00\\x01'*4*48000*2);w.close()" "$out"`,
  ].join("\n"));
  chmodSync(tool, 0o755);
  const child = Bun.spawn(["python3", "-s", join(import.meta.dir, "..", "src", "music", "yue2_worker.py")], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const run = join(dir, "run");
  const worker = plannedWorker(workerHandle(child as never, "yue2-test", { pauseTree: true }), tool, run);
  const stages: string[] = [];
  const output = join(dir, "song.m4a");
  const reply = await worker.send({ id: "a", task: "text2music", caption: "thrash metal, snarl", lyrics: "[Verse]\nhello there", duration_s: 60, seed: 5, output, ckpt_dir: "/m", ffmpeg: FFMPEG! }, { onEvent: (event) => stages.push(event.stage), deadlineMs: 60_000 });
  expect(reply).toMatchObject({ ok: true, seed: 5, task: "text2music" });
  expect(reply.peak_bytes).toBeGreaterThan(0);
  expect(stages).toEqual(["load", "plan", "plan", "music", "mix", "mix", "save"]);
  expect(statSync(output).size).toBeGreaterThan(1000);
  expect(existsSync(run) ? Bun.spawnSync(["ls", run]).stdout.toString().trim() : "").toBe("");
  worker.kill(0);
  rmSync(dir, { recursive: true, force: true });
});
