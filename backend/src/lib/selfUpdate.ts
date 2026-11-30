// SELF-UPDATE-01: the Stack's own update. Opt-in check of getmaipai/stack's latest GitHub release (the same off switch as every other
// update check, `stack.updates.enabled`), and an apply that runs the installer already placed beside the build
// (`<prefix>/install.sh update --tag <tag>`): it downloads, verifies the checksum, unpacks to releases/<tag>, swaps `current`, keeps
// `previous`, restarts through the service manager, waits for /healthz and points `current` back if the new build does not answer.
// That logic lives once, in scripts/install.sh; this file only decides whether an update may run, starts it so it outlives this process
// (the restart ends the Stack), and reads back what it did. data/ is never touched. Plan: docs/plans/self-update-2026-11-29.md.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "@/lib/fs";
import { basename, dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { meta } from "@/db/schema";
import packageJson from "../../package.json";
import { routedFetch } from "@/egress/bound";
import { emitWatchEvent } from "@/lib/events";
import { conditionalHeaders, updatesEnabled, type UpdateFetcher } from "@/updates/catalog";

export const SELF_UPDATE_LATEST_URL = "https://api.github.com/repos/getmaipai/stack/releases/latest";
export const SELF_UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const SELF_UPDATE_FETCH_TIMEOUT_MS = 10_000;
/** A run with no exit file after this long is called failed (the helper was killed with the computer, say). */
export const SELF_UPDATE_RUN_LIMIT_MS = 10 * 60 * 1000;

const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;
const KEY_RECORD = "selfUpdate.record";
const KEY_CHECKED = "selfUpdate.checked";
const readKey = (key: string) => db.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).get()?.value ?? null;
const writeKey = (key: string, value: string) => db.insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } }).run();
const deleteKey = (key: string) => db.delete(meta).where(eq(meta.key, key)).run();

export const isReleaseTag = (tag: string): boolean => TAG_PATTERN.test(tag);
function tagParts(tag: string): [number, number, number] | null { const m = TAG_PATTERN.exec(tag); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; }
/** True when `a` is a newer release than `b`; false when either is not a plain vX.Y.Z tag. */
export function isNewerTag(a: string, b: string): boolean {
  const x = tagParts(a), y = tagParts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! > y[i]!;
  return false;
}

export interface SelfUpdateLayout { prefix: string; installedTag: string; installScript: string }
let layoutOverride: SelfUpdateLayout | null | undefined;
export function __setSelfUpdateLayoutForTests(layout: SelfUpdateLayout | null | undefined): void { layoutOverride = layout; }

/** The standalone install this process runs from: `<prefix>/releases/<tag>/<binary>` with `<prefix>/install.sh` and a `current` link. Null for a Stack Home placed, or one run from source. */
export function selfUpdateLayout(execPath: string = process.execPath): SelfUpdateLayout | null {
  if (layoutOverride !== undefined) return layoutOverride;
  try {
    const real = realpathSync(execPath);
    const releaseDir = dirname(real);
    const releases = dirname(releaseDir);
    if (basename(releases) !== "releases") return null;
    const prefix = dirname(releases);
    const installScript = join(prefix, "install.sh");
    if (!existsSync(installScript) || !lstatSync(join(prefix, "current")).isSymbolicLink()) return null;
    return { prefix, installedTag: basename(releaseDir), installScript };
  } catch { return null; }
}

/** The tag of the build that answers: the `current` link's target (after an update the file read at start says the same). */
export function installedTag(layout: SelfUpdateLayout | null = selfUpdateLayout()): string {
  if (layout) {
    try { const version = readFileSync(join(layout.prefix, "releases", layout.installedTag, "VERSION"), "utf8").trim(); if (isReleaseTag(version)) return version; } catch { /* fall through */ }
    return layout.installedTag;
  }
  return `v${packageJson.version}`;
}

const platformName = () => process.platform === "darwin" ? "darwin" : "linux";
const archName = () => process.arch === "arm64" ? "arm64" : "x64";
export const tarballName = (tag: string) => `maipai-stack-${tag}-${platformName()}-${archName()}.tar.gz`;

interface Record_ { newest: string; since: string }
function readRecord(): Record_ | null {
  const raw = readKey(KEY_RECORD);
  if (!raw) return null;
  try { const p = JSON.parse(raw) as Partial<Record_>; return typeof p.newest === "string" && typeof p.since === "string" && isReleaseTag(p.newest) ? { newest: p.newest, since: p.since } : null; } catch { return null; }
}
/** The kept record, cleared when the installed build has caught up with it. */
function currentRecord(): Record_ | null {
  const record = readRecord();
  if (!record) return null;
  if (!isNewerTag(record.newest, installedTag())) { deleteKey(KEY_RECORD); return null; }
  return record;
}

export interface SelfUpdateCheckOptions { fetcher?: UpdateFetcher; now?: Date; force?: boolean }
/** Reads the newest release and keeps it when it is newer than this build and has a build for this computer. Nothing is downloaded. No request when checks are off or the last one was under 12 hours ago (unless forced). Never throws. */
export async function checkSelfUpdate(options: SelfUpdateCheckOptions = {}): Promise<void> {
  if (!updatesEnabled()) return;
  const now = options.now ?? new Date();
  const last = Date.parse(readKey(KEY_CHECKED) ?? "");
  if (!options.force && Number.isFinite(last) && now.getTime() >= last && now.getTime() - last < SELF_UPDATE_CHECK_INTERVAL_MS) return;
  writeKey(KEY_CHECKED, now.toISOString());
  const fetcher = options.fetcher ?? routedFetch("update.check");
  try {
    const response = await fetcher(SELF_UPDATE_LATEST_URL, { headers: { accept: "application/vnd.github+json", "user-agent": conditionalHeaders(null)["user-agent"] ?? "maipai-stack" }, signal: AbortSignal.timeout(SELF_UPDATE_FETCH_TIMEOUT_MS) });
    if (!response.ok) return;
    const body = await response.json() as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown };
    const tag = body.tag_name;
    if (typeof tag !== "string" || !isReleaseTag(tag) || body.draft === true || body.prerelease === true) return;
    const names = new Set((Array.isArray(body.assets) ? body.assets : []).map((asset) => (asset as { name?: unknown } | null)?.name).filter((name): name is string => typeof name === "string"));
    if (!names.has(tarballName(tag)) || !names.has("SHA256SUMS")) { deleteKey(KEY_RECORD); return; }
    if (!isNewerTag(tag, installedTag())) { deleteKey(KEY_RECORD); return; }
    const kept = readRecord();
    if (!kept || kept.newest !== tag) emitWatchEvent("stack.update_available", { installed: installedTag(), available: tag });
    writeKey(KEY_RECORD, JSON.stringify({ newest: tag, since: kept && kept.newest === tag ? kept.since : now.toISOString() }));
  } catch { /* Silent: the last record stays. */ }
}

// ---- the run: files the helper leaves under <prefix>/.self-update/ ----
const runDir = (layout: SelfUpdateLayout) => join(layout.prefix, ".self-update");
interface RunMeta { action: "update" | "rollback"; from: string; to: string | null; startedAt: string }
export type SelfUpdateRunState = "idle" | "running" | "updated" | "rolled_back" | "failed";
export interface SelfUpdateRun { state: SelfUpdateRunState; action: "update" | "rollback" | null; from: string | null; to: string | null; started_at: string | null; message: string | null }

function lastLines(text: string, count: number): string {
  return text.split("\n").map((line) => line.trim()).filter(Boolean).slice(-count).join(" ");
}

export function readRun(layout: SelfUpdateLayout | null = selfUpdateLayout(), now: Date = new Date()): SelfUpdateRun {
  const idle: SelfUpdateRun = { state: "idle", action: null, from: null, to: null, started_at: null, message: null };
  if (!layout) return idle;
  const dir = runDir(layout);
  let run: RunMeta;
  try { run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunMeta; } catch { return idle; }
  const log = (() => { try { return readFileSync(join(dir, "log"), "utf8"); } catch { return ""; } })();
  const exit = (() => { try { return readFileSync(join(dir, "log.exit"), "utf8").trim(); } catch { return null; } })();
  const base = { action: run.action, from: run.from, to: run.to, started_at: run.startedAt };
  if (exit === null) {
    return now.getTime() - Date.parse(run.startedAt) > SELF_UPDATE_RUN_LIMIT_MS
      ? { ...base, state: "failed", message: "The update did not finish. The Stack's data was not touched; check the page again, or run the installer by hand." }
      : { ...base, state: "running", message: null };
  }
  if (exit === "0") return { ...base, state: "updated", message: null };
  // The installer's own last line says what went wrong; when it also went back the old build is running again.
  const wentBack = /is running again|Going back/.test(log);
  // When it went back, the page says so itself; what is left to add is why (the installer's line before its own closing one).
  const lines = log.split("\n").map((line) => line.trim()).filter(Boolean);
  const message = wentBack ? (lines.slice(0, -1).at(-1) ?? "").replace(/\s*Going back to \S+$/, "") || null : lastLines(log, 2) || "The update failed and nothing was changed.";
  return { ...base, state: wentBack ? "rolled_back" : "failed", message };
}

export interface SelfUpdateState {
  managed: boolean; managed_reason: string | null; checks_enabled: boolean;
  installed: string; available: string | null; available_since: string | null; last_checked: string | null;
  previous: string | null; run: SelfUpdateRun;
}

function previousTag(layout: SelfUpdateLayout): string | null {
  try { const target = basename(readlinkSync(join(layout.prefix, "previous"))); return existsSync(join(layout.prefix, "releases", target)) ? target : null; } catch { return null; }
}

export function selfUpdateState(): SelfUpdateState {
  const layout = selfUpdateLayout();
  const record = currentRecord();
  return {
    managed: layout !== null,
    managed_reason: layout ? null : "This Stack was not installed by the Stack's own installer, so it cannot update itself. Home's installer, or the person who built it, updates it.",
    checks_enabled: updatesEnabled(),
    installed: installedTag(layout),
    available: record?.newest ?? null,
    available_since: record?.since ?? null,
    last_checked: readKey(KEY_CHECKED),
    previous: layout ? previousTag(layout) : null,
    run: readRun(layout),
  };
}

export class SelfUpdateError extends Error { constructor(message: string, readonly code: string) { super(message); } }

export type HelperLauncher = (command: string[], env: Record<string, string>, cwd: string) => void;

/** Starts the helper so it outlives this process: the restart the installer asks for stops the Stack, and with it anything still in its service unit. */
export const defaultLauncher: HelperLauncher = (command, env, cwd) => {
  const systemdRun = process.platform === "linux" ? Bun.which("systemd-run") : null;
  const full = systemdRun
    ? [systemdRun, "--user", "--collect", "--quiet", `--unit=maipai-stack-self-update-${Date.now()}`, ...Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`), "--working-directory", cwd, ...command]
    : command;
  const child = spawn(full[0]!, full.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
};
let launcher: HelperLauncher = defaultLauncher;
export function __setHelperLauncherForTests(next: HelperLauncher | null): void { launcher = next ?? defaultLauncher; }

function helperEnv(layout: SelfUpdateLayout): Record<string, string> {
  const env: Record<string, string> = { STACK_PREFIX: layout.prefix, STACK_PORT: process.env.STACK_PORT ?? process.env.PORT ?? "8770" };
  for (const key of ["STACK_RELEASE_BASE_URL", "STACK_BUN_BIN", "STACK_SERVICE_LABEL", "STACK_SERVICE_PROGRAM", "STACK_DATA_DIR", "PATH", "HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) if (process.env[key]) env[key] = process.env[key]!;
  return env;
}

function start(action: "update" | "rollback", to: string | null): SelfUpdateRun {
  const layout = selfUpdateLayout();
  if (!layout) throw new SelfUpdateError("This Stack was not installed by the Stack's own installer, so it cannot update itself.", "not_managed");
  if (readRun(layout).state === "running") throw new SelfUpdateError("An update is already running. Wait for it to finish.", "already_running");
  const dir = runDir(layout);
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, "log.exit"), { force: true });
  writeFileSync(join(dir, "log"), "");
  const meta_: RunMeta = { action, from: installedTag(layout), to, startedAt: new Date().toISOString() };
  writeFileSync(join(dir, "run.json"), JSON.stringify(meta_));
  const log = join(dir, "log");
  const args = action === "update" ? ["update", "--tag", to!] : ["rollback"];
  // The shell wrapper writes the installer's exit code beside its log, so the restarted Stack can say how it went.
  launcher(["sh", "-c", 'out="$1"; shift; "$@" >"$out" 2>&1; echo $? >"$out.exit"', "sh", log, "bash", layout.installScript, ...args], helperEnv(layout), layout.prefix);
  return readRun(layout);
}

/** Starts an update to the tag the last check found. Throws SelfUpdateError with a code the route maps to a status. */
export function applySelfUpdate(tag: string): SelfUpdateRun {
  if (!isReleaseTag(tag)) throw new SelfUpdateError("A release name looks like v0.2.0.", "bad_tag");
  const record = currentRecord();
  if (!record || record.newest !== tag) throw new SelfUpdateError(`${tag} is not the newer release this Stack found. Check for updates first.`, "unknown_tag");
  return start("update", tag);
}

export function rollbackSelfUpdate(): SelfUpdateRun {
  const layout = selfUpdateLayout();
  if (layout && !previousTag(layout)) throw new SelfUpdateError("There is no earlier build to go back to.", "no_previous");
  return start("rollback", layout ? previousTag(layout) : null);
}

export function __resetSelfUpdateForTests(): void { deleteKey(KEY_RECORD); deleteKey(KEY_CHECKED); layoutOverride = undefined; launcher = defaultLauncher; }
