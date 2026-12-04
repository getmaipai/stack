// YUE2CPP-01: puts the pinned yue2.cpp source on the computer and builds `yue-synth` from it, inside the song-gen environment's folder. Nothing here is
// vendored: both archives are downloaded and checked against their sha256 (the same door every engine download uses), extracted, built once and left
// in place. A finished build is recognized by a marker that names both commits, so a changed pin builds again and a half-finished build is redone.
// The compiler is the one Apple's command line tools provide (clang, make); CMake comes from the song-gen environment's pinned wheel.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { cpus } from "node:os";
import { downloadUrl } from "@/lib/download";
import { managedEnv } from "@/lib/uvEnvironment";
import { registerOwned } from "@/lib/ownedProcesses";
import { extractArchive } from "@maipai/core/src/archive";
import { YUE2CPP_BUILD_TARGET, YUE2CPP_GGML, YUE2CPP_SOURCE, synthBuildCommands } from "./yue2cpp";

export interface Yue2cppPaths { root: string; src: string; ggml: string; build: string; synth: string; marker: string }
/** Where everything of the build lives, under one root (the song-gen environment's folder). */
export function yue2cppPaths(root: string): Yue2cppPaths {
  const dir = join(root, "yue2cpp");
  return { root: dir, src: join(dir, "src"), ggml: join(dir, "ggml"), build: join(dir, "build"), synth: join(dir, "build", YUE2CPP_BUILD_TARGET), marker: join(dir, ".built") };
}
const markerText = (): string => `${YUE2CPP_SOURCE.commit}\n${YUE2CPP_GGML.commit}\n`;
/** Whether the tool is built from exactly the pinned sources. */
export function yue2cppReady(root: string): boolean {
  const paths = yue2cppPaths(root);
  try { return existsSync(paths.synth) && readFileSync(paths.marker, "utf8") === markerText(); } catch { return false; }
}

async function run(command: string[], cwd: string, signal?: AbortSignal): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", env: managedEnv() });
  const owned = registerOwned("song-build", child.pid ?? -1);
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  owned.refresh(); owned.finished();
  signal?.removeEventListener("abort", abort);
  if (signal?.aborted) throw new Error("The song engine build was cancelled.");
  if (code !== 0) throw new Error(`${command.slice(0, 2).join(" ")} exited ${code}: ${(err || out).trim().split("\n").slice(-4).join(" | ")}`);
}

/** Downloads, checks and extracts one pinned archive into `dest` (made empty first). */
async function fetchSource(pin: { label: string; url: string; sha256: string; approxBytes: number }, dest: string, tmp: string, signal?: AbortSignal): Promise<void> {
  rmSync(tmp, { force: true });
  await downloadUrl(pin.url, tmp, { expectedSha256: pin.sha256, expectedBytes: pin.approxBytes, signal, purpose: "engine.download" });
  rmSync(dest, { recursive: true, force: true });
  await extractArchive(tmp, dest);
  rmSync(tmp, { force: true });
}

/** Installs the pinned sources and builds `yue-synth`. Safe to call again: a finished build is left alone. `cmake` is the song-gen environment's. */
export async function ensureYue2cppBuilt(root: string, cmake: string, onProgress: (phase: string) => void = () => {}, signal?: AbortSignal): Promise<void> {
  if (yue2cppReady(root)) return;
  const paths = yue2cppPaths(root);
  if (!existsSync("/usr/bin/make") || !Bun.which("cc")) {
    throw new Error("Making songs needs Apple's developer tools, which are not on this computer. Install them with the command xcode-select --install, then try again.");
  }
  if (!existsSync(cmake)) throw new Error("The song engine's build tool is missing from its environment. Remove and install the song engine again from the Engines page.");
  mkdirSync(paths.root, { recursive: true });
  rmSync(paths.marker, { force: true });
  onProgress("source");
  await fetchSource(YUE2CPP_SOURCE, paths.src, join(paths.root, ".source.download"), signal);
  await fetchSource(YUE2CPP_GGML, paths.ggml, join(paths.root, ".ggml.download"), signal);
  onProgress("build");
  rmSync(paths.build, { recursive: true, force: true });
  const [configure, build] = synthBuildCommands({ cmake, src: paths.src, ggml: paths.ggml, build: paths.build, jobs: Math.max(1, cpus().length) });
  await run(configure, paths.root, signal);
  await run(build, paths.root, signal);
  if (!existsSync(paths.synth)) throw new Error(`The song engine built but ${YUE2CPP_BUILD_TARGET} is not in it. Remove and install the song engine again from the Engines page.`);
  writeFileSync(paths.marker, markerText());
}
