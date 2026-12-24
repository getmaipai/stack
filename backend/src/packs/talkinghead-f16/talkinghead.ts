// TALKINGHEAD-01: everything that is specific to the TalkingHead lip-sync model and to the audio.cpp runtime that runs it. It lives in this folder,
// never in the Stack's shared code (rule E7): the pinned sources and weights, the arguments the tool is started with, how its output is read, the
// request limits and the gate order. All of it is plain data and pure functions, so a test can name every case with no model and no GPU
// (tests/talkinghead.test.ts). The files and processes around it are in `talkingheadInstall.ts` and `talkinghead/talkingHead.ts`.
//
// Not a `model-pack.json` pack: the pinned spec's job names (`StackJobName`) have no talking-head job, and a job name is a commons change. The
// folder is named like a pack so the next step (a spec job name, then a model-pack.json here) moves nothing.
//
// What runs: the audio.cpp C++ program `audiocpp_cli`, built here from one pinned source archive with Apple's command line tools, and one
// pinned f16 GGUF (0.28 GB) that holds the audio encoder, the motion model, the face finder, the portrait front end and the renderer. The
// model animates a portrait from speech audio and makes no speech of its own. It accepts a picture with a face and says so plainly when it finds none.

/** The program's own source (a single archive: ggml and every library it builds against are inside it, nothing is fetched at build time). */
export const TALKINGHEAD_SOURCE = {
  label: "audio.cpp source",
  commit: "a89dfa695b06644e58effd308fbc7c34007c80d9",
  url: "https://codeload.github.com/0xShug0/audio.cpp/tar.gz/a89dfa695b06644e58effd308fbc7c34007c80d9",
  sha256: "72d8501fc3e58239a5ed264c2d0e2cf5c20a1cb548d370650a0f249e287e047f",
  approxBytes: 119_611_017,
} as const;

/** The one weights file: the f16 "full" package of the model. Pinned by the package repository's revision and by sha256 (the file's Hub LFS id). */
export const TALKINGHEAD_WEIGHTS = {
  id: "talkinghead-full-f16",
  repo: "audio-cpp/TalkingHead-GGUF",
  revision: "fbf257f22b6d3ea3715eb1ba75a66b9ec255341e",
  file: "talkinghead-full-f16.gguf",
  url: "https://huggingface.co/audio-cpp/TalkingHead-GGUF/resolve/fbf257f22b6d3ea3715eb1ba75a66b9ec255341e/talkinghead-full-f16.gguf",
  sha256: "567b1d8c187d523a75388315035310ecb4c6691bc3e8184c93a8e276aa5e5b43",
  approxBytes: 275_213_248,
} as const;

export const TALKINGHEAD_FAMILY = "talkinghead";
/** The one program a talking head needs, and the models the build is cut down to (the build embeds the package spec so the GGUF loads on its own). */
export const TALKINGHEAD_BUILD_TARGET = "audiocpp_cli";
export const TALKINGHEAD_BUILD_MODELS = "talkinghead";

/** What a request may carry. The model reads 16 kHz mono speech; Home sends exactly that, and a file of any other shape is refused with the fix. */
export const TALKINGHEAD_LIMITS = {
  max_audio_seconds: 30,
  min_audio_seconds: 0.5,
  max_audio_bytes: 2_000_000,
  sample_rate: 16_000,
  max_image_bytes: 20 * 1024 * 1024,
  max_megapixels: 16,
  min_image_edge: 128,
  head_motion: { min: 0, max: 2 },
} as const;
/** Frames per second of the engine's output (measured: 100 frames for 4 s of speech). */
export const TALKINGHEAD_FPS = 25;
/** Measured 2026-12-23 on the Mac Studio (M5 Max), a 4 s line: `/usr/bin/time -l` peak memory footprint 0.93 GB, resident 1.09 GB. A job asks the governor for a margin over it. */
export const TALKINGHEAD_PEAK_BYTES = 2 * 1_073_741_824;
export const TALKINGHEAD_MEASURED = { footprintBytes: 926_418_720, residentBytes: 1_093_926_912, seconds: 16.3, audioSeconds: 4, on: "2026-12-23" } as const;
/** The engine gives up on a request after this long (a 30 s line is about eight times a 4 s one). */
export const TALKINGHEAD_DEADLINE_MS = 600_000;

// ---- the gate order ----
// The Stack holds no age or consent policy of its own: Home decides who is a child, a teen or an adult and whether this person may be made to talk
// from this photo, and says so on the request. The Stack refuses a request that does not say, and checks in a fixed order so a refused gate never
// reaches the model: 1. the age band (`audience`), 2. the photo consent (`photo_consent`), 3. the files, 4. only then the model.

export type TalkingHeadAudience = "adult" | "minor";
export interface TalkingHeadGateFields { audience?: string | undefined; photo_consent?: boolean | string | undefined }
export type TalkingHeadRefusal = { code: "audience_required" | "audience_invalid" | "consent_required"; message: string; status: 422 };

export const AUDIENCE_REQUIRED_MESSAGE = "Say who this is for: send audience as adult or minor. Home sets it from the person's age band.";
export const CONSENT_REQUIRED_MESSAGE = "This picture has no consent to make it talk. Home sends photo_consent=true only after the person in the picture agreed; ask them first.";

/** Which gate refuses this request, or null when both pass. The audience is checked first; a request that fails it is never told about consent. */
export function talkingHeadGate(fields: TalkingHeadGateFields): TalkingHeadRefusal | null {
  const audience = fields.audience;
  if (audience === undefined || audience === "") return { code: "audience_required", message: AUDIENCE_REQUIRED_MESSAGE, status: 422 };
  if (audience !== "adult" && audience !== "minor") return { code: "audience_invalid", message: `The audience "${String(audience).slice(0, 20)}" is not one this Stack knows. Send adult or minor.`, status: 422 };
  const consent = fields.photo_consent;
  if (consent !== true && consent !== "true") return { code: "consent_required", message: CONSENT_REQUIRED_MESSAGE, status: 422 };
  return null;
}

// ---- the audio file ----

export interface WavFacts { seconds: number; sampleRate: number; channels: number; bitsPerSample: number }
/** Reads a PCM WAV header; null when the bytes are not a WAV this reader understands. */
export function readWav(bytes: Uint8Array): WavFacts | null {
  if (bytes.length < 44) return null;
  const text = (at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  let format: { tag: number; channels: number; rate: number; bits: number } | null = null;
  while (at + 8 <= bytes.length) {
    const id = text(at, 4);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt " && at + 8 + 16 <= bytes.length) format = { tag: view.getUint16(at + 8, true), channels: view.getUint16(at + 10, true), rate: view.getUint32(at + 12, true), bits: view.getUint16(at + 22, true) };
    else if (id === "data") {
      if (!format || format.tag !== 1 || format.channels < 1 || format.rate < 1 || format.bits < 8) return null;
      const available = Math.min(size, bytes.length - (at + 8));
      return { seconds: available / (format.channels * (format.bits / 8)) / format.rate, sampleRate: format.rate, channels: format.channels, bitsPerSample: format.bits };
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

export type TalkingHeadInputRefusal = { code: "bad_audio" | "audio_too_long" | "audio_too_short" | "audio_too_large" | "bad_image" | "image_too_large" | "image_too_small" | "bad_head_motion"; message: string; status: 413 | 422 };

/** Checks the audio file before anything starts: a 16 kHz mono 16-bit WAV, 0.5 to 30 seconds. */
export function checkAudio(bytes: Uint8Array): TalkingHeadInputRefusal | null {
  if (bytes.length > TALKINGHEAD_LIMITS.max_audio_bytes) return { code: "audio_too_large", message: `The audio file is over ${TALKINGHEAD_LIMITS.max_audio_bytes / 1_000_000} MB. Send at most ${TALKINGHEAD_LIMITS.max_audio_seconds} seconds of 16 kHz mono speech.`, status: 413 };
  const wav = readWav(bytes);
  if (!wav) return { code: "bad_audio", message: "The audio could not be read. Send a WAV file: 16 kHz, mono, 16-bit.", status: 422 };
  if (wav.sampleRate !== TALKINGHEAD_LIMITS.sample_rate || wav.channels !== 1 || wav.bitsPerSample !== 16) return { code: "bad_audio", message: `The audio is ${wav.sampleRate} Hz, ${wav.channels} channel${wav.channels === 1 ? "" : "s"}, ${wav.bitsPerSample}-bit. Convert it to a 16 kHz, mono, 16-bit WAV and send it again.`, status: 422 };
  if (wav.seconds > TALKINGHEAD_LIMITS.max_audio_seconds) return { code: "audio_too_long", message: `The audio is ${Math.round(wav.seconds)} seconds. Send at most ${TALKINGHEAD_LIMITS.max_audio_seconds} seconds.`, status: 422 };
  if (wav.seconds < TALKINGHEAD_LIMITS.min_audio_seconds) return { code: "audio_too_short", message: `The audio is under ${TALKINGHEAD_LIMITS.min_audio_seconds} seconds. Send a line of speech.`, status: 422 };
  return null;
}

/** Checks the picture's kind and size (PNG or JPEG), given its measured size, before anything starts. */
export function checkImage(bytes: Uint8Array, size: { width: number; height: number } | null): TalkingHeadInputRefusal | null {
  if (bytes.length > TALKINGHEAD_LIMITS.max_image_bytes) return { code: "image_too_large", message: `The picture is over ${TALKINGHEAD_LIMITS.max_image_bytes / 1024 / 1024} MB. Send a smaller one.`, status: 413 };
  if (!size) return { code: "bad_image", message: "The picture could not be read. Send a PNG or JPEG picture.", status: 422 };
  if (size.width * size.height > TALKINGHEAD_LIMITS.max_megapixels * 1_000_000) return { code: "image_too_large", message: `The picture is over ${TALKINGHEAD_LIMITS.max_megapixels} megapixels. Send a smaller one.`, status: 413 };
  if (Math.min(size.width, size.height) < TALKINGHEAD_LIMITS.min_image_edge) return { code: "image_too_small", message: `The picture is under ${TALKINGHEAD_LIMITS.min_image_edge} pixels on a side. Send a larger one with the face clear.`, status: 422 };
  return null;
}

// ---- the process ----

export interface TalkingHeadArgs { program: string; model: string; audio: string; image: string; outDir: string; seed?: number | undefined; headMotion?: number | undefined; platform?: string; /** The reader of the process's peak memory; null runs the tool bare. */ timeTool?: string | null }
/** The argument list the tool is started with. The picture and the speech are files in the job's private folder, never on a command line. `/usr/bin/time -l` reports the peak memory footprint. */
export function talkingHeadArgv(args: TalkingHeadArgs): string[] {
  const platform = args.platform ?? process.platform;
  const timeTool = args.timeTool === undefined ? (platform === "darwin" ? "/usr/bin/time" : null) : args.timeTool;
  return [
    ...(timeTool ? [timeTool, "-l"] : []),
    args.program, "--family", TALKINGHEAD_FAMILY, "--task", "gen", "--backend", platform === "darwin" ? "metal" : "cpu", "--threads", "4",
    "--model", args.model, "--audio", args.audio, "--request-option", `reference_image_file=${args.image}`,
    ...(args.seed !== undefined ? ["--request-option", `seed=${Math.trunc(args.seed)}`] : []),
    ...(args.headMotion !== undefined ? ["--request-option", `head_motion=${args.headMotion}`] : []),
    "--out-dir", args.outDir, "--log",
  ];
}

export interface BuildPaths { cmake: string; src: string; build: string; jobs: number; generator?: "Ninja" | null }
/** The two commands that build the tool: configure with Metal and the single-model cut (the same flags the program's own Mac build script passes for a deployment build), then build only the CLI. */
export function talkingHeadBuildCommands(paths: BuildPaths): [string[], string[]] {
  return [
    [paths.cmake, "-S", paths.src, "-B", paths.build, "-DCMAKE_BUILD_TYPE=Release", "-DENGINE_ENABLE_CUDA=OFF", "-DENGINE_ENABLE_VULKAN=OFF", "-DENGINE_ENABLE_METAL=ON", "-DENGINE_ENABLE_OPENMP=OFF", "-DENGINE_ENABLE_LLAMAFILE=ON", "-DENGINE_ENABLE_NATIVE_CPU=ON", "-DGGML_OPENMP=OFF", "-DGGML_METAL_EMBED_LIBRARY=ON", "-DENGINE_BUILD_TESTS=OFF", "-DENGINE_BUILD_EXAMPLES=OFF", "-DAUDIOCPP_DEPLOYMENT_BUILD=ON", "-DAUDIOCPP_BUILD_NATIVE_MODEL_MANAGER=OFF", "-DAUDIOCPP_MODEL_SET=custom", `-DAUDIOCPP_MODELS=${TALKINGHEAD_BUILD_MODELS}`, ...(paths.generator ? ["-G", paths.generator] : [])],
    [paths.cmake, "--build", paths.build, "--target", TALKINGHEAD_BUILD_TARGET, "--parallel", String(paths.jobs)],
  ];
}

// ---- reading what the tool says ----

/** The engine's own line `[info][talkinghead] RGB output: 512x512, 25 fps`, read from its log. */
export function parseOutputFormat(log: string): { width: number; height: number; fps: number } | null {
  const match = /RGB output:\s*(\d+)x(\d+),\s*(\d+(?:\.\d+)?)\s*fps/.exec(log);
  return match ? { width: Number(match[1]), height: Number(match[2]), fps: Number(match[3]) } : null;
}
/** Peak memory footprint in bytes from the `/usr/bin/time -l` report, or null. */
export function parsePeakFootprint(report: string): number | null {
  const match = /(\d+)\s+peak memory footprint/.exec(report);
  return match ? Number(match[1]) : null;
}
/** The tool's last error line, with its prefix removed (`audiocpp_cli failed: ...`). */
export function lastFailureLine(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => /failed:|error:|Error/i.test(line));
  const line = lines[lines.length - 1] ?? "";
  return line.replace(/^audiocpp_cli failed:\s*/, "").slice(0, 300);
}

export const NO_FACE_MESSAGE = "No face was found in this picture. Choose a picture where one face is clear and looks toward the camera.";
export type TalkingHeadFailure = { code: "no_face" | "engine_failed"; message: string; status: 422 | 500 };
/** What a failed run means for the person: a missing face is the picture's fault and says what to change; anything else is the engine's. */
export function classifyFailure(stderr: string): TalkingHeadFailure {
  const line = lastFailureLine(stderr);
  if (/no usable face|no face|face not (?:found|detected)/i.test(line) || /no usable face/i.test(stderr)) return { code: "no_face", message: NO_FACE_MESSAGE, status: 422 };
  return { code: "engine_failed", message: "The talking picture could not be made. Try again, and if it keeps failing send a different picture.", status: 500 };
}
