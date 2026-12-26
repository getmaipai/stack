// DRIVE-REMOUNT-01 (2026-11-29): a drive can be plugged in and powered while
// macOS never mounts its volume (seen on the live hub: the 2 TB external
// NVMe sat attached as disk6 with "2TB-E" unmounted, and the Stack said "not
// connected" for hours, which also hid the video and music models stored on
// it). The volume guard already notices a drive is missing; this module
// does the one thing a person would do next: it finds an attached,
// unmounted volume whose name is exactly the missing drive's folder name and
// asks macOS to mount it. It only ever mounts a volume that carries the
// registered drive's own name, only one such volume (two means it cannot
// tell which, so it says so), only on macOS, and never more than once a
// minute per drive.
import { basename } from "node:path";
import { knownVolumes, probeVolume } from "@/lib/volumeGuard";
import { logger } from "@/lib/log";
import { registeredDriveStates } from "@/lib/disks";
import { list as listHealth, raise, resolve as resolveHealth } from "@/lib/health";

export interface UnmountedVolume { id: string; name: string }
export interface RemountDeps {
  /** Every attached volume with a name and no mount point. */
  unmounted: () => Promise<UnmountedVolume[]>;
  mount: (id: string) => Promise<boolean>;
  now: () => number;
}

const RETRY_MS = 60_000;
const lastTry = new Map<string, number>();

const COMMAND_TIMEOUT_MS = 15_000;
export interface RunChild { stdout: ReadableStream | null; exited: Promise<unknown>; kill: () => void }
export interface RunOptions { timeoutMs?: number; spawn?: (command: string[], stdin: Uint8Array | "ignore") => RunChild }

/** Runs one command and returns its output; a command still running after the timeout (a hung diskutil) is killed and gives what it printed so far. */
export async function sh(command: string[], stdin?: string, options: RunOptions = {}): Promise<string> {
  const spawn = options.spawn ?? ((cmd, input) => Bun.spawn(cmd, { stdin: input, stdout: "pipe", stderr: "ignore" }) as unknown as RunChild);
  const child = spawn(command, stdin === undefined ? "ignore" : new TextEncoder().encode(stdin));
  const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
  try {
    const out = child.stdout ? await new Response(child.stdout).text() : "";
    await child.exited;
    return out;
  } finally { clearTimeout(timer); }
}

/** Walks `diskutil list -plist` (as JSON): any node with a DeviceIdentifier and VolumeName but no MountPoint is attached and unmounted. */
export function findUnmounted(tree: unknown): UnmountedVolume[] {
  const out: UnmountedVolume[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    const item = node as Record<string, unknown>;
    if (typeof item.DeviceIdentifier === "string" && typeof item.VolumeName === "string" && item.VolumeName && !item.MountPoint) out.push({ id: item.DeviceIdentifier, name: item.VolumeName });
    Object.values(item).forEach(visit);
  };
  visit(tree);
  return out;
}

export const defaultRemountDeps: RemountDeps = {
  unmounted: async () => {
    const plist = await sh(["diskutil", "list", "-plist"]);
    const json = await sh(["plutil", "-convert", "json", "-o", "-", "-"], plist);
    return findUnmounted(JSON.parse(json));
  },
  mount: async (id) => (await sh(["diskutil", "mount", id])).includes("mounted"),
  now: () => Date.now(),
};

/** One pass: remounts each missing /Volumes drive that is attached but unmounted. Returns the drive folders it mounted. */
export async function remountMissingDrives(deps: RemountDeps = defaultRemountDeps, platform: string = process.platform, options: { force?: boolean } = {}): Promise<string[]> {
  if (platform !== "darwin") return [];
  const missing = knownVolumes().filter((v) => v.state === "missing" && v.root.startsWith("/Volumes/") && (options.force || deps.now() - (lastTry.get(v.root) ?? 0) >= RETRY_MS));
  if (missing.length === 0) return [];
  let candidates: UnmountedVolume[];
  try { candidates = await deps.unmounted(); } catch (error) { logger.appendLine(JSON.stringify({ event: "drive.remount-scan-failed", reason: error instanceof Error ? error.message : String(error) })); return []; }
  const mounted: string[] = [];
  for (const volume of missing) {
    lastTry.set(volume.root, deps.now());
    const matches = candidates.filter((c) => c.name === basename(volume.root));
    if (matches.length !== 1) {
      if (matches.length > 1) logger.appendLine(JSON.stringify({ event: "drive.remount-ambiguous", root: volume.root, candidates: matches.map((m) => m.id) }));
      continue;
    }
    const ok = await deps.mount(matches[0]!.id).catch(() => false);
    logger.appendLine(JSON.stringify({ event: ok ? "drive.remounted" : "drive.remount-failed", root: volume.root, device: matches[0]!.id }));
    if (ok) { await probeVolume(volume.root); mounted.push(volume.root); }
  }
  return mounted;
}

export const DRIVE_HEALTH_PREFIX = "drive.missing.";

/** DRIVE-HEALTH-01: a drive that is added but not usable is a "needs attention" item with a Repair button, like every other problem; it clears when the drive answers. A drive still being checked raises nothing. */
export function syncDriveHealth(): void {
  const open = new Set(listHealth().map((item) => item.code));
  for (const drive of registeredDriveStates()) {
    const code = `${DRIVE_HEALTH_PREFIX}${drive.id}`;
    if (drive.state === "connected") { if (open.has(code)) resolveHealth(code); continue; }
    if (drive.state === "checking" || open.has(code)) continue;
    raise({ code, severity: "warning", title: `${drive.label} needs attention`, text: `${drive.message ?? "The drive is not usable."} Models and other files stored on it are unavailable until it is back.`, cause: drive.message ?? "The drive is not usable.", fix: { label: "Repair", action: "retry_download" } });
  }
}

/** The Repair button: mounts the drive if macOS left it unmounted, asks it again, and says what happened. */
export async function repairDrive(code: string): Promise<{ ok: boolean; result: string }> {
  const id = code.slice(DRIVE_HEALTH_PREFIX.length);
  const drive = registeredDriveStates().find((d) => d.id === id);
  if (!drive) { resolveHealth(code); return { ok: true, result: "That drive is no longer added." }; }
  await remountMissingDrives(defaultRemountDeps, process.platform, { force: true }).catch(() => []);
  await probeVolume(drive.rootPath);
  const after = registeredDriveStates().find((d) => d.id === id);
  if (after?.state === "connected") { resolveHealth(code); return { ok: true, result: `${drive.label} is connected again.` }; }
  return { ok: false, result: after?.message ?? drive.message ?? "The drive is still not usable." };
}

export function __resetRemountForTests(): void { lastTry.clear(); }

/** Checks every 20 s for a registered drive that is attached but not mounted. Returns the stop function. */
export function startDriveRemountWatch(intervalMs = 20_000): () => void {
  const timer = setInterval(() => { void remountMissingDrives().catch(() => {}).finally(() => { try { syncDriveHealth(); } catch { /* health is best effort */ } }); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
