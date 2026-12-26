// One builder for every Python environment the Stack assembles: the
// pinned uv build (an engine archive, checksummed), a venv on a managed
// Python, a committed requirements file with hashes synced into it, a
// ready marker written last. Pocket TTS (STACK-94c) and ComfyUI
// (STACK-13b) both build this way; a platform with no requirements
// file yet cannot build and says so. Every cache and HOME the tools
// touch lives under data/, and the daemon's own secrets never travel.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { ENGINE_READY_MARKER, installedEnginePin } from "@/lib/engineCatalog";
import { engineBinaryPath, ensureEngine } from "@/lib/engineInstall";
import { dataDir, enginesDir } from "@/lib/paths";
import { hfHubRoot } from "@/lib/store/layout";
import { readEngineManifest, writeEngineManifest } from "@/lib/store/manifests";
import { bumpStackGeneration } from "@/lib/stackGeneration";
import { registerOwned } from "@/lib/ownedProcesses";
import { resolveEgress } from "@/egress/resolve";
import { loadForResolve } from "@/egress/store";
import { issueRelayToken, startRelay } from "@/egress/relay";

export const MANAGED_PYTHON = "3.12";
/** The environment's own ready marker, distinct from an engine
 * archive's `.engine-ready` in the same directory (ComfyUI's source
 * lands there first): a source that extracted is not an environment
 * that built. */
export const ENV_READY_MARKER = ".env-ready";

export interface UvEnvironmentSpec {
  /** The engine name (`pocket-tts`, `comfyui`) and version: the venv lives under data/engines/<name>/<version>/venv. */
  name: string;
  version: string;
  root: string;
  /** The hashed requirements file for this platform, or null when none exists yet. */
  requirements: string | null;
  /** Install an explicitly closed, hashed wheel set without following upstream extras or conditional dependencies. */
  noDeps?: boolean;
  /** A file that proves the environment can serve (the console script, the entry file). */
  proof: string;
}

export function uvVenvPath(root: string): string { return join(root, "venv"); }
export function uvVenvPython(root: string): string { return join(uvVenvPath(root), "bin", "python"); }
export function uvEnvironmentReady(spec: Pick<UvEnvironmentSpec, "root" | "proof"> & Partial<Pick<UvEnvironmentSpec, "name" | "version">>): boolean {
  if (existsSync(join(spec.root, ENV_READY_MARKER)) && existsSync(spec.proof)) return true;
  // Before STACK-13b an environment with no source archive (Pocket TTS)
  // wrote the engine marker for itself; such a root, whose manifest
  // names its requirements file and no archive, is renamed once.
  if (spec.name && spec.version && existsSync(spec.proof) && existsSync(join(spec.root, ENGINE_READY_MARKER))) {
    const manifest = readEngineManifest(spec.name, spec.version);
    if (manifest?.assetUrl.startsWith("requirements:")) { renameSync(join(spec.root, ENGINE_READY_MARKER), join(spec.root, ENV_READY_MARKER)); return true; }
  }
  return false;
}

const packageList = (text: string): string => [...text.matchAll(/^([A-Za-z0-9._-]+==[^\s;\\]+)/gm)].map((match) => match[1]!.toLowerCase()).sort().join("\n");

/** Built from a different package list than the Stack now pins (an update changed a version, often for a security fix).
 * The environment's own copy of the list, written when it was built, is the record; with no copy there is nothing to compare. */
export function uvEnvironmentStale(spec: Pick<UvEnvironmentSpec, "root" | "requirements">): boolean {
  const built = join(spec.root, "requirements.txt");
  if (!spec.requirements || !existsSync(built)) return false;
  return packageList(readFileSync(built, "utf8")) !== packageList(readFileSync(spec.requirements, "utf8"));
}

/** onnxruntime's Python wheel (measured on 1.31.0, 2026-12-26) connects to Microsoft's
 * OneCollector about 12 s after the first session (5 KB out). Only this variable, set
 * before the import, stops it; disable_telemetry_events() does not. Every Python worker
 * gets it, last, so no caller can switch it back on. */
export const NO_ORT_TELEMETRY: Record<string, string> = { ORT_DISABLE_TELEMETRY: "1" };

/** uv's own homes and the caches a Python tool writes, all under data/:
 * the managed interpreter, the wheel cache, HOME (so nothing lands in
 * the person's account), the hub cache. The daemon's secrets key stays
 * with the daemon; only what `extra` names goes. */
export function managedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const inherited = { ...process.env as Record<string, string> };
  for (const key of Object.keys(inherited)) if (key === "STACK_SECRETS_KEY" || key.startsWith("MAIPAI_SECRETS")) delete inherited[key];
  return {
    ...inherited,
    HOME: join(dataDir, "home"),
    UV_PYTHON_INSTALL_DIR: join(enginesDir, "uv", "python"),
    UV_CACHE_DIR: join(enginesDir, "uv", "cache"),
    HF_HUB_CACHE: hfHubRoot,
    HF_HUB_DISABLE_TELEMETRY: "1",
    ...extra,
    ...NO_ORT_TELEMETRY,
  };
}

export async function run(command: string[], env: Record<string, string>, signal?: AbortSignal): Promise<void> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env });
  const owned = registerOwned("uv-installer", child.pid ?? -1);
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  owned.refresh();
  owned.finished();
  signal?.removeEventListener("abort", abort);
  if (signal?.aborted) throw new Error("The environment build was cancelled.");
  if (code !== 0) throw new Error(`${command.slice(0, 3).join(" ")} exited ${code}: ${(err || out).trim().split("\n").slice(-5).join(" | ")}`);
}

const building = new Map<string, { promise: Promise<void>; control: AbortController; waiting: number }>();

/** Joins the build running under `name`, or starts one with `start`. Each
 * caller's signal cancels only that caller's wait; the build itself stops
 * only when every caller that joined it has aborted, so one caller's
 * cancel never fails another's install. */
export function joinSharedBuild(name: string, start: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<void> {
  let entry = building.get(name);
  if (!entry) {
    const control = new AbortController();
    const promise = start(control.signal).finally(() => { building.delete(name); });
    entry = { promise, control, waiting: 0 };
    building.set(name, entry);
  }
  if (!signal) { entry.waiting += 1; return entry.promise; }
  const joined = entry;
  joined.waiting += 1;
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      joined.waiting -= 1;
      if (joined.waiting === 0) joined.control.abort();
      reject(new Error("The environment build was cancelled."));
    };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    joined.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/** Builds an environment once; a second caller during the build waits
 * on the same promise, so two installs never race on one venv.
 * Progress is by phase (uv, python, packages): uv reports no byte
 * counts a job could show. */
export function ensureUvEnvironment(spec: UvEnvironmentSpec, onProgress: (phase: string) => void = () => {}, options: { signal?: AbortSignal } = {}): Promise<void> {
  if (uvEnvironmentReady(spec) && !uvEnvironmentStale(spec)) return Promise.resolve();
  return joinSharedBuild(spec.name, (signal) => buildUvEnvironment(spec, onProgress, { signal }), options.signal);
}

/** The macOS the hashed requirements were compiled for: torch 2.13
 * ships macOS 14 wheels only, so an older Mac is refused with the
 * reason before uv fails on a platform tag. */
export const MACOS_FLOOR = 14;
export function macosMajor(): number | null {
  if (process.platform !== "darwin") return null;
  const major = Number(String(Bun.spawnSync(["sw_vers", "-productVersion"]).stdout).trim().split(".")[0]);
  return Number.isFinite(major) ? major : null;
}

/** Copies the requirements file onto the real disk under the environment's root and returns that path. */
export async function materializeRequirements(root: string, source: string): Promise<string> {
  mkdirSync(root, { recursive: true });
  const target = join(root, "requirements.txt");
  writeFileSync(target, await Bun.file(source).text());
  return target;
}

async function buildUvEnvironment(spec: UvEnvironmentSpec, onProgress: (phase: string) => void, options: { signal?: AbortSignal }): Promise<void> {
  if (!spec.requirements) throw new Error(`No hashed requirements file for ${process.platform} ${process.arch} yet; the ${spec.name} environment cannot be built on this machine.`);
  const macos = macosMajor();
  if (macos !== null && macos < MACOS_FLOOR) throw new Error(`The ${spec.name} environment needs macOS ${MACOS_FLOOR} or later (this Mac runs ${macos}); torch 2.13 ships wheels for macOS 14 only.`);
  const uvPin = installedEnginePin("uv");
  if (!uvPin) throw new Error(`No pinned uv build for ${process.platform} ${process.arch}.`);
  onProgress("uv");
  await ensureEngine(uvPin, () => {}, { signal: options.signal, activate: true });
  const uv = engineBinaryPath(uvPin);
  const venv = uvVenvPath(spec.root);
  // The marker goes first: a build that fails must read as not ready, so the next use builds again.
  rmSync(join(spec.root, ENV_READY_MARKER), { force: true });
  rmSync(venv, { recursive: true, force: true });
  mkdirSync(spec.root, { recursive: true });
  const resolved = resolveEgress({ purpose: "engine.environment", ...loadForResolve() });
  let relayToken: ReturnType<typeof issueRelayToken> | null = null;
  let env: Record<string, string>;
  if (resolved.route === "direct") env = managedEnv();
  else {
    await startRelay();
    relayToken = issueRelayToken({ purpose: "engine.environment", egress: resolved.route.name });
    env = managedEnv({ HTTP_PROXY: relayToken.proxyUrl, HTTPS_PROXY: relayToken.proxyUrl });
  }
  onProgress("python");
  try {
  await run([uv, "venv", venv, "--python", MANAGED_PYTHON], env, options.signal);
  onProgress("packages");
  // In the compiled daemon the requirements file lives in Bun's virtual
  // filesystem (/$bunfs/...), which uv cannot open: write it to disk first.
  const requirements = await materializeRequirements(spec.root, spec.requirements);
  await run([uv, "pip", ...(spec.noDeps ? ["install", "--no-deps", "-r"] : ["sync"]), requirements, "--python", uvVenvPython(spec.root), "--require-hashes"], env, options.signal);
  } finally { relayToken?.revoke(); }
  if (!existsSync(spec.proof)) throw new Error(`The ${spec.name} environment built but ${spec.proof.split("/").pop()} is not in it.`);
  writeFileSync(join(spec.root, ENV_READY_MARKER), new Date().toISOString());
  // An engine whose archive wrote the manifest keeps it; an environment
  // with no archive (Pocket TTS) records its requirements file.
  if (!readEngineManifest(spec.name, spec.version)) writeEngineManifest({ kind: "engine", name: spec.name, tag: spec.version, assetUrl: `requirements:${spec.requirements.split("/").pop()}`, sizeBytes: 0, githubDigest: "", sha256: "", extractedAt: new Date().toISOString(), blobs: [] });
  bumpStackGeneration(`engine ${spec.name} environment built at ${spec.version}`);
}
