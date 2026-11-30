// OS-UPDATES-01: the computer's operating system updates, shown and (on Linux, with the person's setting and a narrow root helper) applied.
// One provider per platform behind one interface; a platform with none says "not available on this computer" and why. Never reboots.
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { settingValues } from "@/settings";
import { careEnv } from "@/care/env";
import type { CareEnv } from "@/care/types";

export const OSCTL_PATH = "/usr/local/sbin/maipai-osctl";
const HISTORY_KEY = "osupdates.history";
const HISTORY_MAX = 20;

export interface OsUpdateItem { name: string; from: string | null; to: string; security: boolean }
export interface OsRead { items: OsUpdateItem[]; reboot_required: boolean; reboot_reasons: string[]; list_refreshed_at: number | null; checked: boolean }
export interface OsProvider {
  id: "apt" | "softwareupdate";
  label: string;
  /** Local state; `network` is true only for Check now (macOS has no local read). */
  read(env: CareEnv, network: boolean): Promise<OsRead>;
  /** Refresh the list from the network (Check now). Resolves with an error sentence or null. */
  refresh(env: CareEnv): Promise<string | null>;
  /** Why applying is not offered on this platform, or null when it is. */
  applyBlocked(env: CareEnv): string | null;
  apply(env: CareEnv): Promise<{ ok: boolean; message: string }>;
}

const rootRun = (env: CareEnv, verb: string, timeout: number) => env.run("sudo", ["-n", OSCTL_PATH, verb], timeout);
const helperPresent = (env: CareEnv) => env.platform === "linux" && env.exists(OSCTL_PATH);

export function parseAptSimulation(text: string): OsUpdateItem[] {
  const items: OsUpdateItem[] = [];
  for (const line of text.split("\n")) {
    const m = /^Inst (\S+)(?: \[([^\]]+)\])? \((\S+) ([^\)]*)\)/.exec(line);
    if (m) items.push({ name: m[1]!, from: m[2] ?? null, to: m[3]!, security: /-security|ESM/.test(m[4]!) });
  }
  return items;
}

export const aptProvider: OsProvider = {
  id: "apt", label: "Ubuntu and Debian packages",
  async read(env) {
    const sim = await env.run("apt-get", ["-s", "upgrade"], 20_000);
    const items = sim.code === 0 ? parseAptSimulation(sim.out) : [];
    const reboot = env.exists("/var/run/reboot-required");
    const reasons = (env.readText("/var/run/reboot-required.pkgs") ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
    const stamp = env.mtime("/var/lib/apt/periodic/update-success-stamp") ?? env.mtime("/var/lib/apt/periodic/update-stamp");
    return { items, reboot_required: reboot, reboot_reasons: reasons, list_refreshed_at: stamp, checked: sim.code === 0 };
  },
  async refresh(env) {
    if (!helperPresent(env)) return "The root helper for operating system updates is not installed on this computer.";
    const r = await rootRun(env, "refresh", 120_000);
    return r.code === 0 ? null : (r.out.trim().split("\n").at(-1) || "The package list could not be refreshed.");
  },
  applyBlocked: (env) => (helperPresent(env) ? null : "The root helper for operating system updates is not installed on this computer."),
  async apply(env) {
    const r = await rootRun(env, "upgrade", 30 * 60_000);
    return { ok: r.code === 0, message: r.out.trim().split("\n").slice(-3).join(" ") };
  },
};

export function parseSoftwareUpdate(text: string): OsUpdateItem[] {
  const items: OsUpdateItem[] = [];
  const re = /\* Label: (.+)\n\s*Title: ([^,]+), Version: ([^,]+),/g;
  for (const m of text.matchAll(re)) items.push({ name: m[2]!.trim(), from: null, to: m[3]!.trim(), security: /security|XProtect|rapid/i.test(m[1]!) });
  return items;
}
let macSeen: OsRead | null = null;
export const macProvider: OsProvider = {
  id: "softwareupdate", label: "macOS Software Update",
  async read(env, network) {
    if (network) {
      const r = await env.run("softwareupdate", ["-l"], 90_000);
      if (r.code === 0) macSeen = { items: parseSoftwareUpdate(r.out), reboot_required: /Action: restart/.test(r.out), reboot_reasons: [], list_refreshed_at: Date.now(), checked: true };
    }
    return macSeen ?? { items: [], reboot_required: false, reboot_reasons: [], list_refreshed_at: null, checked: false };
  },
  async refresh() { return null; },
  applyBlocked: () => "macOS updates restart the computer, so the Stack only lists them. Install them in System Settings, General, Software Update.",
  async apply() { return { ok: false, message: "Not offered on macOS." }; },
};

export const providerFor = (env: CareEnv): OsProvider | null => (env.platform === "linux" && env.exists("/usr/bin/apt-get") ? aptProvider : env.platform === "darwin" ? macProvider : null);

export interface OsRun { state: "idle" | "running" | "done" | "failed"; action: "check" | "apply" | null; started_at: string | null; finished_at: string | null; message: string | null }
export interface OsHistoryEntry { at: string; action: "check" | "apply"; ok: boolean; pending_before: number; message: string }

let run: OsRun = { state: "idle", action: null, started_at: null, finished_at: null, message: null };
let lastRead: OsRead | null = null;
let lastReadAt: number | null = null;
const readKey = () => db.select({ value: meta.value }).from(meta).where(eq(meta.key, HISTORY_KEY)).get()?.value ?? null;
export function history(): OsHistoryEntry[] { try { return JSON.parse(readKey() ?? "[]") as OsHistoryEntry[]; } catch { return []; } }
function remember(entry: OsHistoryEntry): void {
  const list = [entry, ...history()].slice(0, HISTORY_MAX);
  db.insert(meta).values({ key: HISTORY_KEY, value: JSON.stringify(list) }).onConflictDoUpdate({ target: meta.key, set: { value: JSON.stringify(list) } }).run();
}

export const applyAllowed = (): boolean => settingValues()["stack.osupdates.apply"] === true;
export const rebootAllowed = (): boolean => settingValues()["stack.admin.allow_reboot"] === true;

export class OsUpdateError extends Error { constructor(readonly code: "not_supported" | "not_allowed" | "blocked" | "busy" | "failed", message: string) { super(message); } }

export async function osUpdatesState(options: { network?: boolean } = {}) {
  const env = careEnv();
  const provider = providerFor(env);
  if (!provider) {
    return { supported: false, reason: "Operating system updates are not available on this computer: the Stack reads them through apt (Ubuntu, Debian) or macOS Software Update, and found neither.", provider: null, checked: false, checked_at: null, list_refreshed_at: null, pending: [] as OsUpdateItem[], security_count: 0, reboot_required: false, reboot_reasons: [] as string[], can_apply: false, apply_blocked: null as string | null, apply_setting: "stack.osupdates.apply", reboot_allowed: rebootAllowed(), run };
  }
  if (run.state !== "running" || options.network) {
    lastRead = await provider.read(env, options.network === true);
    lastReadAt = Date.now();
  } else lastRead ??= await provider.read(env, false);
  const r = lastRead!;
  const blocked = provider.applyBlocked(env) ?? (applyAllowed() ? null : "Applying updates is off. Turn on Allow the Stack to install operating system updates in Settings first.");
  return {
    supported: true, reason: null as string | null, provider: provider.label, checked: r.checked,
    checked_at: lastReadAt ? new Date(lastReadAt).toISOString() : null,
    list_refreshed_at: r.list_refreshed_at ? new Date(r.list_refreshed_at).toISOString() : null,
    pending: r.items, security_count: r.items.filter((i) => i.security).length, reboot_required: r.reboot_required, reboot_reasons: r.reboot_reasons,
    can_apply: blocked === null && r.items.length > 0 && run.state !== "running", apply_blocked: blocked, apply_setting: "stack.osupdates.apply", reboot_allowed: rebootAllowed(), run,
  };
}

/** Check now: refresh the package list from the network (the package manager's own mirrors, or Apple), then read again. */
export async function checkOsUpdates() {
  const env = careEnv();
  const provider = providerFor(env);
  if (!provider) throw new OsUpdateError("not_supported", "Operating system updates are not available on this computer.");
  if (run.state === "running") throw new OsUpdateError("busy", "An update is already running. Wait for it to finish.");
  run = { state: "running", action: "check", started_at: new Date().toISOString(), finished_at: null, message: null };
  const failure = await provider.refresh(env);
  const state = await osUpdatesState({ network: true });
  run = { state: failure ? "failed" : "done", action: "check", started_at: run.started_at, finished_at: new Date().toISOString(), message: failure };
  remember({ at: run.finished_at!, action: "check", ok: !failure, pending_before: state.pending.length, message: failure ?? `${state.pending.length} updates found.` });
  return osUpdatesState();
}

/** Install the pending updates. Needs the setting, the helper and a platform that allows it; runs in the background and never restarts the computer. */
export async function applyOsUpdates() {
  const env = careEnv();
  const provider = providerFor(env);
  if (!provider) throw new OsUpdateError("not_supported", "Operating system updates are not available on this computer.");
  if (!applyAllowed()) throw new OsUpdateError("not_allowed", "Applying updates is off. Turn on Allow the Stack to install operating system updates in Settings first.");
  const blocked = provider.applyBlocked(env);
  if (blocked) throw new OsUpdateError("blocked", blocked);
  if (run.state === "running") throw new OsUpdateError("busy", "An update is already running. Wait for it to finish.");
  const before = (lastRead ?? await provider.read(env, false)).items.length;
  run = { state: "running", action: "apply", started_at: new Date().toISOString(), finished_at: null, message: null };
  void (async () => {
    let result = { ok: false, message: "The update could not start." };
    try { result = await provider.apply(env); } catch { /* keep the sentence above */ }
    lastRead = await provider.read(env, false).catch(() => lastRead);
    lastReadAt = Date.now();
    run = { state: result.ok ? "done" : "failed", action: "apply", started_at: run.started_at, finished_at: new Date().toISOString(), message: result.message || null };
    remember({ at: run.finished_at!, action: "apply", ok: result.ok, pending_before: before, message: result.message });
  })();
  return osUpdatesState();
}

export function __resetOsUpdatesForTests(): void { run = { state: "idle", action: null, started_at: null, finished_at: null, message: null }; lastRead = null; lastReadAt = null; macSeen = null; }
export const __osRunDone = async (): Promise<void> => { while (run.state === "running") await new Promise((r) => setTimeout(r, 5)); };
