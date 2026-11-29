// VOLUME-STALL-01 (2026-11-29): the Stack runs one JavaScript thread, so a
// synchronous file call that never returns freezes every route, /healthz
// included. Two things make that happen on a real hub: macOS holds the
// first open of a file on a removable or network volume until someone
// answers the "wants to access files on a removable volume" prompt (a new
// Stack build is a new program to macOS, so it asks again), and a drive
// that is asleep, unplugged mid-call or a network share that dropped
// answers late or never. Both were measured on the Studio: the main thread
// sat in openat() while the port still accepted connections.
//
// This module is the one place that decides whether a path on such a
// volume may be touched from the main thread. A volume is "ready" only
// after a probe (an async directory read, which runs off the main thread
// and is the call that triggers and absorbs the permission prompt)
// answered within the time limit. Until then, and whenever the latest
// probe failed or timed out, every synchronous call `@/lib/fs` makes on a
// path there fails fast as if the drive were unplugged, so the code that
// already handles an unplugged drive handles a stalled one too. It has no
// imports from the rest of the Stack (the fs wrapper and the database
// both depend on it).
import { readdir } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";

export type VolumeState = "ready" | "checking" | "not_responding" | "missing" | "no_permission";
export interface VolumeStatus { root: string; state: VolumeState; checked_at: string | null; since: string | null; message: string | null }
type Probe = (root: string) => Promise<unknown>;
interface Entry { state: VolumeState; checkedAt: number; since: number; pending: Promise<void> | null; detail: string | null }

const PROBE_TIMEOUT_MS = 3_000;
/** A ready volume is probed again in the background once its last answer is this old; the answer is still used meanwhile. */
const READY_FRESH_MS = 30_000;
/** A volume that did not answer is asked again no sooner than this. */
const RETRY_MS = 5_000;

const registered = new Set<string>();
const entries = new Map<string, Entry>();
let probe: Probe = (root) => readdir(root);
let probeTimeoutMs = PROBE_TIMEOUT_MS;
// The test suite registers drives under scratch folders and reads them at once; there an unprobed volume counts as ready unless a test turns this off.
let assumeReadyUntilProbed = process.env.NODE_ENV === "test";
let watchTimer: ReturnType<typeof setInterval> | null = null;

const strip = (path: string): string => (path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path);

/** The drive folders the household added (the `disks` table). Each is its own volume, whatever its path. */
export function setRegisteredVolumeRoots(roots: Iterable<string>): void {
  const next = new Set([...roots].filter((root) => isAbsolute(root)).map((root) => strip(resolve(root))));
  if (next.size === registered.size && [...next].every((root) => registered.has(root))) return;
  registered.clear();
  for (const root of next) registered.add(root);
}

/** The volume a path lives on when it is not the system disk: a registered drive folder (the longest match wins), else a mount point under /Volumes (macOS) or /mnt, /media, /run/media (Linux). Null for the system disk. */
export function volumeRootOf(input: string): string | null {
  const path = isAbsolute(input) ? input : resolve(input);
  let best: string | null = null;
  for (const root of registered) if ((path === root || path.startsWith(root + sep)) && (!best || root.length > best.length)) best = root;
  if (best) return best;
  // The common case, a path on the system disk, is decided by one or two prefix checks with no allocation.
  if (process.platform === "darwin" ? !path.startsWith("/Volumes/") : !(path.startsWith("/mnt/") || path.startsWith("/media/") || path.startsWith("/run/media/"))) return null;
  const parts = path.split(sep);
  // parts[0] is "" for an absolute path.
  if (process.platform === "darwin" && parts[1] === "Volumes" && parts[2]) return parts[2] === "Macintosh HD" ? null : `${sep}Volumes${sep}${parts[2]}`;
  if (process.platform !== "darwin") {
    if ((parts[1] === "mnt" || parts[1] === "media") && parts[2]) return `${sep}${parts[1]}${sep}${parts[2]}`;
    if (parts[1] === "run" && parts[2] === "media" && parts[3] && parts[4]) return `${sep}run${sep}media${sep}${parts[3]}${sep}${parts[4]}`;
  }
  return null;
}

function entryOf(root: string): Entry {
  let entry = entries.get(root);
  if (!entry) { entry = { state: "checking", checkedAt: 0, since: Date.now(), pending: null, detail: null }; entries.set(root, entry); }
  return entry;
}

function settle(entry: Entry, state: VolumeState, detail: string | null): void {
  if (entry.state !== state) entry.since = Date.now();
  entry.state = state; entry.detail = detail; entry.checkedAt = Date.now();
}

/** Asks the volume once, off the main thread, and resolves within the time limit whatever the volume does. A probe still waiting from before is not doubled. */
export function probeVolume(root: string): Promise<VolumeState> {
  const entry = entryOf(root);
  if (!entry.pending) {
    let timedOut = false;
    const started = probe(root).then(
      () => settle(entry, "ready", null),
      (error: NodeJS.ErrnoException) => {
        const code = error?.code ?? "";
        if (code === "EPERM" || code === "EACCES") settle(entry, "no_permission", code);
        else if (code === "ENOENT" || code === "ENOTDIR") settle(entry, "missing", code);
        else settle(entry, "not_responding", code || String(error?.message ?? error));
      },
    ).finally(() => { entry.pending = null; });
    entry.pending = started;
    const limit = new Promise<void>((done) => {
      const timer = setTimeout(() => { timedOut = true; done(); }, probeTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      void started.then(() => { clearTimeout(timer); done(); });
    });
    return limit.then(() => {
      // The call is still out: the volume is asleep, gone, or waiting on a permission prompt. Its late answer settles the state when it comes.
      if (timedOut && entry.pending) settle(entry, "not_responding", "timeout");
      return entry.state;
    });
  }
  return Promise.race([entry.pending.then(() => entry.state), new Promise<VolumeState>((done) => { const timer = setTimeout(() => done(entry.state), probeTimeoutMs); (timer as unknown as { unref?: () => void }).unref?.(); })]);
}

function refresh(root: string, entry: Entry): void {
  const age = Date.now() - entry.checkedAt;
  if (entry.pending) return;
  if (entry.state === "ready" ? age >= READY_FRESH_MS : age >= RETRY_MS || entry.checkedAt === 0) void probeVolume(root);
}

/** Whether a synchronous call on this path may run now. Never touches the disk: it reads the last probe and, when that is old, starts a new one in the background. */
export function volumeReadyFor(path: string): boolean {
  const root = volumeRootOf(path);
  if (!root) return true;
  const entry = entries.get(root);
  if (!entry || entry.checkedAt === 0) {
    entryOf(root); refresh(root, entryOf(root));
    return assumeReadyUntilProbed;
  }
  refresh(root, entry);
  return entry.state === "ready";
}

const MESSAGES: Record<Exclude<VolumeState, "ready">, (root: string) => string> = {
  checking: (root) => `The drive at ${root} is being checked. Try again in a few seconds.`,
  not_responding: (root) => `The drive at ${root} is not responding. It may be asleep, unplugged, or waiting for someone to click Allow on a "wants to access files" prompt on the Stack computer. Answer the prompt or reconnect the drive; the Stack checks again every few seconds.`,
  missing: (root) => `The drive at ${root} is not connected. Plug it back in or choose another drive.`,
  no_permission: (root) => `The Stack is not allowed to read the drive at ${root}. On the Stack computer, open System Settings, Privacy & Security, Files and Folders (or Full Disk Access), and allow MaiPai Stack.`,
};

export function volumeStatus(root: string): VolumeStatus {
  const entry = entries.get(root);
  const state: VolumeState = entry && entry.checkedAt > 0 ? entry.state : assumeReadyUntilProbed ? "ready" : "checking";
  if (entry) refresh(root, entry); else refresh(root, entryOf(root));
  return { root, state, checked_at: entry?.checkedAt ? new Date(entry.checkedAt).toISOString() : null, since: entry?.since ? new Date(entry.since).toISOString() : null, message: state === "ready" ? null : MESSAGES[state](root) };
}

/** The status of the volume a path is on; null for the system disk. */
export function volumeStatusOf(path: string): VolumeStatus | null { const root = volumeRootOf(path); return root ? volumeStatus(root) : null; }

/** Every volume the Stack knows of (registered drives and any it was asked about), for the health and disk views. */
export function knownVolumes(): VolumeStatus[] { return [...new Set([...registered, ...entries.keys()])].sort().map(volumeStatus); }

/** The error a blocked synchronous call throws. Its code is ENOENT, the same an unplugged drive gives, so every caller that copes with a missing drive copes with this one; `volumeState` tells them apart. */
export class VolumeNotReadyError extends Error {
  readonly code = "ENOENT";
  readonly errno = -2;
  readonly syscall: string;
  readonly path: string;
  readonly volumeState: VolumeState;
  readonly volumeRoot: string;
  constructor(syscall: string, path: string, status: VolumeStatus) {
    super(`ENOENT: ${status.message ?? "drive not ready"} (${syscall} '${path}')`);
    this.name = "VolumeNotReadyError"; this.syscall = syscall; this.path = path; this.volumeState = status.state; this.volumeRoot = status.root;
  }
}

/** Throws VolumeNotReadyError when a synchronous call on this path must not run now. */
export function assertVolumeReady(syscall: string, path: string): void {
  if (volumeReadyFor(path)) return;
  throw new VolumeNotReadyError(syscall, path, volumeStatusOf(path)!);
}

/** Probes every registered drive and waits for the answers, at most `budgetMs`. The daemon calls it before its start-up work, so a drive that answers is ready and one that does not reads as not responding instead of freezing start-up. */
export async function primeVolumes(budgetMs = PROBE_TIMEOUT_MS): Promise<VolumeStatus[]> {
  const roots = [...registered];
  await Promise.race([Promise.all(roots.map((root) => probeVolume(root))), new Promise<void>((done) => { const timer = setTimeout(done, budgetMs); (timer as unknown as { unref?: () => void }).unref?.(); })]);
  return roots.map(volumeStatus);
}

/** Probes every known volume on a timer so a drive that wakes, is plugged back in, or gets its permission is ready again without a request having to ask first. */
export function startVolumeWatch(intervalMs = 15_000): () => void {
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = setInterval(() => { for (const root of new Set([...registered, ...entries.keys()])) if (!entries.get(root)?.pending) void probeVolume(root); }, intervalMs);
  (watchTimer as unknown as { unref?: () => void }).unref?.();
  return () => { if (watchTimer) clearInterval(watchTimer); watchTimer = null; };
}

export function __configureVolumeGuardForTests(options: { probe?: Probe | null; timeoutMs?: number; assumeReadyUntilProbed?: boolean; reset?: boolean }): void {
  if (options.reset) { entries.clear(); registered.clear(); }
  if (options.probe !== undefined) probe = options.probe ?? ((root) => readdir(root));
  if (options.timeoutMs !== undefined) probeTimeoutMs = options.timeoutMs;
  if (options.assumeReadyUntilProbed !== undefined) assumeReadyUntilProbed = options.assumeReadyUntilProbed;
}
