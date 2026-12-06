// YUE2CPP-01 (owner decision 2026-12-04): everything that is specific to the YuE2-3B song model and to yue2.cpp, the runtime that makes its songs.
// It lives in this pack, never in the Stack's shared code: the caption hint for heavy genres, the request the tool reads, the arguments it is
// started with, the pinned sources it is built from and the commands that build it. All of it is plain data and pure functions, so a test can name
// every case with no model and no GPU (tests/yue2cpp.test.ts). The files and processes around it are in `yue2cppBuild.ts` and `music/songEngine.ts`.
//
// Why yue2.cpp and not the 8-bit MLX port (listening test, 2026-12-04): the Q8_0 GGUF build sounded better, and the MLX build had a slight keyboard
// tone in distorted guitars. Both run the same YuE2-3B weights. The C++ source (ServeurpersoCom/yue2.cpp, MIT) and its ggml tree are pinned to one
// commit each by archive checksum and are downloaded and built on the computer, never vendored.

/** The tool's own source and the ggml tree it builds against (a submodule upstream, so a second archive). */
export const YUE2CPP_SOURCE = {
  label: "yue2.cpp source",
  commit: "e646d5228911ae1b81ac2a261115a255848ce85f",
  url: "https://codeload.github.com/ServeurpersoCom/yue2.cpp/tar.gz/e646d5228911ae1b81ac2a261115a255848ce85f",
  sha256: "1c1d034e42c3d6ff65b9d3899b0631944a98c340422f81c28a98bb478888e2f0",
  approxBytes: 917_283,
} as const;
export const YUE2CPP_GGML = {
  label: "ggml source for yue2.cpp",
  commit: "ef4555b7aede4467a5de803b103615e0a5f30dd8",
  url: "https://codeload.github.com/ServeurpersoCom/ggml/tar.gz/ef4555b7aede4467a5de803b103615e0a5f30dd8",
  sha256: "5e9c6bc3f06804d437d1ff4cbc5070593de3f3e0a25bd9dd34029e28e94a4c6d",
  approxBytes: 4_690_741,
} as const;
/** The one program a song needs: the whole pipeline (score, semantic codes, flow-matching latents, VAE, file) from a request file. */
export const YUE2CPP_BUILD_TARGET = "yue-synth";
/** The two files the tool is given, by their names in the pinned model folder. */
export const YUE2CPP_MODEL_FILES = { backbone: "YuE2-3B-Q8_0.gguf", vae: "YuE2-Vae-F32.gguf" } as const;

/** The shortest and longest song this model is asked for (40 ms per semantic frame: 4500 frames is 180 s). */
export const YUE2CPP_MIN_SECONDS = 10;
export const YUE2CPP_MAX_SECONDS = 180;
export const YUE2CPP_DEFAULT_SECONDS = 60;
export const YUE2CPP_MAX_TEXT_CHARS = 4000;
/** R12f: the measured peak memory (bytes, as `/usr/bin/time -l` reports it) of a song of 30, 60, 90 and 180 s on an idle Studio. `null` means not measured yet: the length is trusted
 * and an out-of-memory failure steps it down (music/memoryFit.ts). Filled by `scripts/measure-song-memory.sh` in an arm window; the 180 s entry is what a longer `max_seconds` may rest on. */
// Measured 2026-12-06 on an idle machine: resident size of the yue-synth process at 30, 60, 90 and 180 s, plus a 1 GB margin (measured 5.27 to 5.28 GB).
export const YUE2CPP_MEMORY_TABLE: Record<30 | 60 | 90 | 180, { peakBytes: number | null }> = { 30: { peakBytes: 6271879680 }, 60: { peakBytes: 6272944640 }, 90: { peakBytes: 6272027136 }, 180: { peakBytes: 6275369472 } };

// ---- the caption hint for heavy genres ----

/** What a heavy caption is given on top of its own words (owner wording, 2026-12-04). Never "shredding": it pulled the guitars toward a keyboard-like lead tone. */
export const YUE2CPP_HEAVY_HINT = "overdriven electric guitar, high-gain amp, crunchy palm-muted power chords, loud live band, raw analog recording";
const HEAVY_GENRE = /\b(?:metal|metalcore|deathcore|thrash|hard rock|heavy rock|punk|grunge|hardcore|djent|sludge|stoner)\b/i;
/** A caption that already describes the guitar tone is left as the person wrote it. */
const NAMES_THE_TONE = /overdriven|distorted|distortion|high-gain|palm-muted|crunch/i;

export function isHeavyGenre(caption: string): boolean { return HEAVY_GENRE.test(caption); }
/** The caption as given, with the heavy-genre hint appended once when it is a heavy genre that does not already name the tone. */
export function captionWithHint(caption: string): string {
  const text = caption.trim();
  if (!text || !isHeavyGenre(text) || NAMES_THE_TONE.test(text)) return text;
  return `${text}, ${YUE2CPP_HEAVY_HINT}`;
}

// ---- the request ----

export interface SongFields { caption?: string; lyrics?: string; bpm?: number; key?: string; language?: string; duration_s?: number; seed?: number }
/** The tool's style line: the caption (with the hint when heavy), plus tempo, key and language only when the request names them and the caption does not. */
export function styleOf(fields: Pick<SongFields, "caption" | "bpm" | "key" | "language">): string {
  const caption = captionWithHint(fields.caption ?? "");
  const extra: string[] = [];
  if (fields.bpm && !/\bbpm\b/i.test(caption)) extra.push(`${Math.round(fields.bpm)} BPM`);
  if (fields.key && !caption.toLowerCase().includes(fields.key.toLowerCase())) extra.push(fields.key);
  const language = fields.language;
  if (typeof language === "string" && language !== "" && language !== "unknown" && !caption.toLowerCase().includes(language.toLowerCase())) extra.push(language);
  return [caption, ...extra].filter(Boolean).join(", ");
}

/** The request file yue-synth reads. Both seeds are the one seed, so the song can be made again from the seed the reply carries. */
export function synthRequest(fields: SongFields): { style: string; lyrics: string; cot: "full"; duration: number; lm_seed: number; seed: number; output_format: "wav16" } {
  const style = styleOf(fields);
  const lyrics = fields.lyrics ?? "";
  if (!style) throw new Error("Describe the music (its style and mood), and give the lyrics.");
  if (!lyrics.trim()) throw new Error("Give the lyrics: this engine makes songs with words.");
  if (style.length > YUE2CPP_MAX_TEXT_CHARS || lyrics.length > YUE2CPP_MAX_TEXT_CHARS) throw new Error(`The description and the lyrics are each limited to ${YUE2CPP_MAX_TEXT_CHARS} characters.`);
  const seconds = Math.min(YUE2CPP_MAX_SECONDS, Math.max(YUE2CPP_MIN_SECONDS, fields.duration_s ?? YUE2CPP_DEFAULT_SECONDS));
  const seed = Number.isInteger(fields.seed) ? (fields.seed as number) : Math.floor(Math.random() * 2_000_000_000);
  return { style, lyrics, cot: "full", duration: seconds, lm_seed: seed, seed, output_format: "wav16" };
}

// ---- the process ----

export interface SynthPaths { synth: string; modelsDir: string; request: string; out: string; platform?: string; /** The reader of the process's peak memory; null runs the tool bare. */ timeTool?: string | null }
/** The argument list the worker starts. The text of the song is in the request file only, never on a command line (`ps` shows command lines).
 * `/usr/bin/time -l` reports the process's peak memory footprint, the number the governor's admission is measured against. */
export function synthArgv(paths: SynthPaths): string[] {
  const platform = paths.platform ?? process.platform;
  const timeTool = paths.timeTool === undefined ? (platform === "darwin" ? "/usr/bin/time" : null) : paths.timeTool;
  return [
    ...(timeTool ? [timeTool, "-l"] : []),
    paths.synth,
    "--model", `${paths.modelsDir}/${YUE2CPP_MODEL_FILES.backbone}`,
    "--vae", `${paths.modelsDir}/${YUE2CPP_MODEL_FILES.vae}`,
    "--request", paths.request,
    "--out", paths.out,
    ...(platform === "darwin" ? ["--device", "MTL0"] : []),
  ];
}

export interface BuildPaths { cmake: string; src: string; ggml: string; build: string; jobs: number }
/** The two commands that build the tool: configure against the pinned ggml tree (Metal and Accelerate BLAS on a Mac), then build only `yue-synth`. */
export function synthBuildCommands(paths: BuildPaths): [string[], string[]] {
  return [
    [paths.cmake, "-S", paths.src, "-B", paths.build, "-DCMAKE_BUILD_TYPE=Release", `-DGGML_SOURCE_DIR=${paths.ggml}`, "-DGGML_BLAS=ON", "-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON", "-DGGML_CCACHE=OFF"],
    [paths.cmake, "--build", paths.build, "--target", YUE2CPP_BUILD_TARGET, "-j", String(paths.jobs)],
  ];
}
