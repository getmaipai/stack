// TALKINGHEAD-01: puts the pinned audio.cpp source and the pinned weights on the computer and builds `audiocpp_cli` from the source. Nothing is vendored:
// both files are downloaded through the Stack's one download door and checked against their sha256 (a file that does not match is refused and removed),
// the source is extracted and built once with Apple's command line tools and CMake, and the result is left in place. A finished install is recognized by
// a marker that names the source commit and the weights hash, so a changed pin installs again and a half-finished build is redone. This is the only
// time the model touches the network; a run itself opens no connection.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { cpus } from "node:os";
import { downloadUrl, sha256OfFile } from "@/lib/download";
import { managedEnv } from "@/lib/uvEnvironment";
import { registerOwned } from "@/lib/ownedProcesses";
import { extractArchive } from "@maipai/core/src/archive";
import { TALKINGHEAD_BUILD_TARGET, TALKINGHEAD_SOURCE, TALKINGHEAD_WEIGHTS, talkingHeadBuildCommands } from "./talkinghead";

export interface TalkingHeadPaths { root: string; src: string; build: string; program: string; weights: string; marker: string }
/** Where everything of the install lives, under one root. */
export function talkingHeadPaths(root: string): TalkingHeadPaths {
  return { root, src: join(root, "src"), build: join(root, "build"), program: join(root, "build", "bin", TALKINGHEAD_BUILD_TARGET), weights: join(root, "weights", TALKINGHEAD_WEIGHTS.file), marker: join(root, ".installed") };
}
const markerText = (): string => `${TALKINGHEAD_SOURCE.commit}\n${TALKINGHEAD_WEIGHTS.sha256}\n`;

/** Whether the program is built from exactly the pinned source and the weights file is the pinned one (size checked here; the hash was checked when it was downloaded). */
export function talkingHeadReady(root: string): boolean {
  const paths = talkingHeadPaths(root);
  try { return existsSync(paths.program) && statSync(paths.weights).size === TALKINGHEAD_WEIGHTS.approxBytes && readFileSync(paths.marker, "utf8") === markerText(); } catch { return false; }
}

/** The weights file only when it is the pinned file, byte for byte; a file that does not match is removed so the next install fetches it again. */
export async function verifyWeights(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  if ((await sha256OfFile(path)) === TALKINGHEAD_WEIGHTS.sha256) return true;
  rmSync(path, { force: true });
  return false;
}

async function run(command: string[], cwd: string, signal?: AbortSignal): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", env: managedEnv() });
  const owned = registerOwned("talkinghead-build", child.pid ?? -1);
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  owned.refresh(); owned.finished();
  signal?.removeEventListener("abort", abort);
  if (signal?.aborted) throw new Error("The talking picture engine build was cancelled.");
  if (code !== 0) throw new Error(`${command.slice(0, 2).join(" ")} exited ${code}: ${(err || out).trim().split("\n").slice(-4).join(" | ")}`);
}

export interface InstallDeps {
  download: typeof downloadUrl;
  extract: (archive: string, dest: string) => Promise<unknown>;
  run: (command: string[], cwd: string, signal?: AbortSignal) => Promise<void>;
  hasCompiler: () => boolean;
}
const realDeps: InstallDeps = { download: downloadUrl, extract: extractArchive, run, hasCompiler: () => existsSync("/usr/bin/make") && !!Bun.which("cc") };

/** Installs the pinned weights and source and builds the program. Safe to call again: a finished install is left alone. `cmake` is the build tool's path. */
export async function ensureTalkingHeadInstalled(root: string, cmake: string, onProgress: (phase: string) => void = () => {}, signal?: AbortSignal, deps: InstallDeps = realDeps): Promise<void> {
  if (talkingHeadReady(root)) return;
  const paths = talkingHeadPaths(root);
  if (!deps.hasCompiler()) throw new Error("Making a talking picture needs Apple's developer tools, which are not on this computer. Install them with the command xcode-select --install, then try again.");
  if (!existsSync(cmake)) throw new Error("Making a talking picture needs the CMake build tool, which was not found. Install the song engine from the Engines page (it brings CMake), then try again.");
  mkdirSync(join(paths.root, "weights"), { recursive: true });
  rmSync(paths.marker, { force: true });
  onProgress("weights");
  // The download door checks the size and the sha256 and removes a file that does not match; verifyWeights covers a file left by an earlier install.
  if (existsSync(paths.weights) && !(await verifyWeights(paths.weights))) onProgress("weights");
  await deps.download(TALKINGHEAD_WEIGHTS.url, paths.weights, { expectedSha256: TALKINGHEAD_WEIGHTS.sha256, expectedBytes: TALKINGHEAD_WEIGHTS.approxBytes, ...(signal ? { signal } : {}), purpose: "model.download" });
  onProgress("source");
  const archive = join(paths.root, ".source.download");
  rmSync(archive, { force: true });
  await deps.download(TALKINGHEAD_SOURCE.url, archive, { expectedSha256: TALKINGHEAD_SOURCE.sha256, expectedBytes: TALKINGHEAD_SOURCE.approxBytes, ...(signal ? { signal } : {}), purpose: "engine.download" });
  rmSync(paths.src, { recursive: true, force: true });
  await deps.extract(archive, paths.src);
  rmSync(archive, { force: true });
  onProgress("build");
  rmSync(paths.build, { recursive: true, force: true });
  const [configure, build] = talkingHeadBuildCommands({ cmake, src: paths.src, build: paths.build, jobs: Math.max(1, cpus().length), generator: Bun.which("ninja") ? "Ninja" : null });
  await deps.run(configure, paths.root, signal);
  await deps.run(build, paths.root, signal);
  if (!existsSync(paths.program)) throw new Error(`The talking picture engine built but ${TALKINGHEAD_BUILD_TARGET} is not in it. Remove and install it again from the Engines page.`);
  writeFileSync(paths.marker, markerText());
  rmSync(paths.src, { recursive: true, force: true });
}
