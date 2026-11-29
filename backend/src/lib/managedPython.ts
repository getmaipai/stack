// MANAGED-PYTHON-01 (2026-11-29): every engine venv's `bin/python` is a link
// into one shared folder, data/engines/uv/python. When that folder vanished
// (it did, on the live hub, on 2026-11-28), 29 venvs broke at once and each
// engine failed with a bare ENOENT while its "ready" marker still said built.
// This module finds venvs whose Python no longer resolves, puts the one
// managed Python back with the pinned uv (a download of one pinned
// interpreter, through the person's egress route when one is set), and says
// so on the health list only when it could not. It runs at start-up, every
// ten minutes, and right before an engine or the search service starts.
import { existsSync, lstatSync, readdirSync } from "@/lib/fs";
import { readlinkSync } from "node:fs";
import { join } from "node:path";
import { installedEnginePin } from "@/lib/engineCatalog";
import { engineBinaryPath, ensureEngine } from "@/lib/engineInstall";
import { raise, resolve as resolveHealth } from "@/lib/health";
import { dataDir } from "@/lib/paths";
import { MANAGED_PYTHON, managedEnv } from "@/lib/uvEnvironment";
import { registerOwned } from "@/lib/ownedProcesses";
import { resolveEgress } from "@/egress/resolve";
import { loadForResolve } from "@/egress/store";
import { issueRelayToken, startRelay } from "@/egress/relay";

export const MANAGED_PYTHON_HEALTH_CODE = "engines.python-missing";
const RECHECK_MS = 10 * 60_000;

const enginesRoot = (): string => join(dataDir, "engines");
const pythonStore = (): string => join(enginesRoot(), "uv", "python");

/** Environment roots (data/engines/<name>/<version>) whose venv Python is a link that no longer resolves. */
export function brokenEnvironments(): string[] {
  const out: string[] = [];
  let names: string[];
  try { names = readdirSync(enginesRoot()); } catch { return out; }
  for (const name of names) {
    if (name === "uv") continue;
    let versions: string[];
    try { versions = readdirSync(join(enginesRoot(), name)); } catch { continue; }
    for (const version of versions) {
      const python = join(enginesRoot(), name, version, "venv", "bin", "python");
      try { if (lstatSync(python).isSymbolicLink() && !existsSync(python)) out.push(join(enginesRoot(), name, version)); } catch { /* no venv here */ }
    }
  }
  return out;
}

/** True when this path is, or is inside, a venv whose Python link is dead and points into the managed store. */
export function pointsAtMissingManagedPython(command: string): boolean {
  try {
    if (!lstatSync(command).isSymbolicLink() || existsSync(command)) return false;
    return readlinkSync(command).startsWith(pythonStore());
  } catch { return false; }
}

let repairing: Promise<{ repaired: number; remaining: number }> | null = null;

/** Puts the managed Python back when any venv lost it. One run at a time; never throws. */
export function repairManagedPython(options: { signal?: AbortSignal } = {}): Promise<{ repaired: number; remaining: number }> {
  if (!repairing) repairing = doRepair(options).finally(() => { repairing = null; });
  return repairing;
}

async function doRepair(options: { signal?: AbortSignal }): Promise<{ repaired: number; remaining: number }> {
  const before = brokenEnvironments();
  if (before.length === 0) { resolveHealth(MANAGED_PYTHON_HEALTH_CODE); return { repaired: 0, remaining: 0 }; }
  let relay: ReturnType<typeof issueRelayToken> | null = null;
  try {
    const uvPin = installedEnginePin("uv");
    if (!uvPin) throw new Error(`No pinned uv build for ${process.platform} ${process.arch}.`);
    await ensureEngine(uvPin, () => {}, { signal: options.signal, activate: true });
    const resolved = resolveEgress({ purpose: "engine.environment", ...loadForResolve() });
    let env: Record<string, string>;
    if (resolved.route === "direct") env = managedEnv();
    else {
      await startRelay();
      relay = issueRelayToken({ purpose: "engine.environment", egress: resolved.route.name });
      env = managedEnv({ HTTP_PROXY: relay.proxyUrl, HTTPS_PROXY: relay.proxyUrl });
    }
    const child = Bun.spawn([engineBinaryPath(uvPin), "python", "install", MANAGED_PYTHON], { stdout: "pipe", stderr: "pipe", env });
    const owned = registerOwned("uv-installer", child.pid ?? -1);
    const [code, , err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    owned.finished();
    if (code !== 0) throw new Error(`uv python install exited ${code}: ${err.trim().split("\n").slice(-3).join(" | ")}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const remaining = brokenEnvironments();
    if (remaining.length > 0) raise({ code: MANAGED_PYTHON_HEALTH_CODE, severity: "warning", title: "Engine Python is missing", text: `${remaining.length} engine environment${remaining.length === 1 ? "" : "s"} lost the shared Python they run on, and the Stack could not download it again. Check this computer's internet connection; the Stack tries again every ten minutes.`, cause: reason, fix: { label: "Try again", action: "retry_download" } });
    return { repaired: 0, remaining: remaining.length };
  } finally { relay?.revoke(); }
  const remaining = brokenEnvironments().length;
  if (remaining === 0) resolveHealth(MANAGED_PYTHON_HEALTH_CODE);
  return { repaired: before.length - remaining, remaining };
}

/** Start-up check and a slow recheck: catches a store that disappears while the Stack runs. Returns the stop function. */
export function startManagedPythonWatch(): () => void {
  void repairManagedPython();
  const timer = setInterval(() => { if (brokenEnvironments().length > 0) void repairManagedPython(); }, RECHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
