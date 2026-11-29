import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "@/lib/fs";
import { PRIMARY_ROLE } from "@/roles";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { resolve } from "node:path";
import { join } from "node:path";
import { CHAT_ENGINES, ENGINE_BINARIES, ENGINE_READY_MARKER, type ChatEngine } from "@/lib/engineCatalog";
import { engineCurrentPath, engineTagRoot } from "@/lib/store/layout";
import { raise, resolve as resolveHealth } from "@/lib/health";
import { bumpStackGeneration } from "@/lib/stackGeneration";
import { emit } from "@/lib/events";
import { currentEngineTag, ensureEngine } from "@/lib/engineInstall";
import type { EngineBinaryPin } from "@/lib/engineCatalog";
import { warmUp } from "@/lib/warmup";
import { chatEngine, getProcess, restartRole, stopRole } from "@/lib/supervisor";
import { holdSelfHeal } from "@/lib/selfHeal";
import { pendingEngineUpdate } from "@/updates/catalog";

/** A swap in flight, in meta from before the link moves until it settles: the tag `current` named and the tag it moves to. A crash leaves it; the next boot reads it (sweepEngineSwaps). */
const swapJournalKey = (name: string): string => `engines.${name}.swap`;
class SimulatedCrash extends Error {}
let crashMidSwap = false;
/** Stops the next swap dead after the old link is removed and before the new one exists, with no cleanup, as a killed process would. */
export function __crashNextEngineSwapForTests(on: boolean): void { crashMidSwap = on; }
export function resolveEnginePin(tag: string): string { return tag.match(/b\d+/)?.[0] ?? tag; }
export interface EngineSwapOptions {
  drain?: () => Promise<void>;
  postLoadCheck?: () => Promise<boolean>;
  emitEvents?: boolean;
}

let updateCount = 0;
let updateOverride: boolean | null = null;
export function updateInProgress(): boolean { return updateOverride ?? updateCount > 0; }
export function __setUpdateInProgressForTests(on: boolean | null): void { updateOverride = on; }
export function beginUpdate(): () => void {
  updateCount++;
  const endHold = holdSelfHeal("A part update");
  let ended = false;
  return () => { if (ended) return; ended = true; endHold(); updateCount = Math.max(0, updateCount - 1); };
}

export async function swapEngine(name: string, tag: string, options: EngineSwapOptions = {}): Promise<void> {
  updateCount++;
  try {
  const target = engineTagRoot(name, tag);
  // The directory exists from the moment a download starts; only the
  // ready marker means the build finished installing and verified.
  if (!existsSync(join(target, ENGINE_READY_MARKER))) throw new Error(`Engine tag is not installed: ${tag}`);
  const current = engineCurrentPath(name);
  const previous = currentEngineTag(name);
  if (previous && previous !== tag) rememberPrevious(name, previous);
  // A swap is a deliberate stop and start; the crash restarter waits it out.
  const endHold = holdSelfHeal(`The ${name} update`);
  try {
    await options.drain?.();
    mkdirSync(resolve(current, ".."), { recursive: true, mode: 0o700 });
    const journal = JSON.stringify({ from: previous, to: tag });
    db.insert(meta).values({ key: swapJournalKey(name), value: journal }).onConflictDoUpdate({ target: meta.key, set: { value: journal } }).run();
    try { unlinkSync(current); } catch { /* First swap. */ }
    if (crashMidSwap) { crashMidSwap = false; throw new SimulatedCrash("crash mid-swap"); }
    symlinkSync(tag, current);
    if (options.postLoadCheck && !await options.postLoadCheck()) throw new Error("The replacement engine failed its post-load check.");
    db.delete(meta).where(eq(meta.key, swapJournalKey(name))).run();
    bumpStackGeneration(`engine ${name} now ${tag}`);
    if (options.emitEvents !== false) emit({ id: "update.applied", data: { kind: "engine", name, tag } });
  } catch (error) {
    if (error instanceof SimulatedCrash) throw error;
    if (previous) {
      try { unlinkSync(current); } catch { /* Restore is best effort. */ }
      try { symlinkSync(previous, current); } catch { /* Health item records the failed rollback. */ }
    }
    db.delete(meta).where(eq(meta.key, swapJournalKey(name))).run();
    if (options.emitEvents !== false) failedSwap(error instanceof Error ? error.message : String(error), name);
    throw error;
  } finally { endHold(); }
  } finally { updateCount = Math.max(0, updateCount - 1); }
}
export async function rollbackEngine(name: string, tag: string): Promise<void> { await swapEngine(name, tag); }
/** The tag the `current` link names; one read, defined with the store. */
export const currentEngine = currentEngineTag;

// The tag `current` pointed at before the last swap: what "go back"
// returns to, kept in meta so a failed swap's fix can find it.
function previousKey(name: string): string { return `engines.${name}.previous`; }
function rememberPrevious(name: string, tag: string): void { db.insert(meta).values({ key: previousKey(name), value: tag }).onConflictDoUpdate({ target: meta.key, set: { value: tag } }).run(); }
export function previousEngine(name: string): string | null {
  const tag = db.select({ value: meta.value }).from(meta).where(eq(meta.key, previousKey(name))).get()?.value ?? null;
  return tag && existsSync(engineTagRoot(name, tag)) ? tag : null;
}
/** The health code of a failed swap names the engine, so the rollback
 * fix moves that engine's link: `failed-swap` for llama-server (the
 * code Home has known since the first swap), `failed-swap.<name>` for
 * any other. */
export function failedSwapCode(name: string): string { return name === "llama-server" ? "failed-swap" : `failed-swap.${name}`; }
export function engineOfFailedSwap(code: string): string { return code === "failed-swap" ? "llama-server" : code.slice("failed-swap.".length); }
export function failedSwap(reason: string, name = "llama-server"): void {
  emit({ id: "update.failed", data: { kind: "engine", name, reason } });
  raise({ code: failedSwapCode(name), severity: "critical", title: `An update of ${name} could not start`, text: reason, cause: reason, fix: { label: "Roll back", action: "rollback_update" } });
}

export type EngineUpdateRunner = (name: string, tag: string, target: StagingTarget) => Promise<void>;
/** A pin for a build named by url, checksum and tag: what the Catalog
 * index describes, or what Home stages beside the current build. */
export interface StagingTarget { url: string; sha256: string; size: number; requires?: string[]; extra?: Array<{ url: string; sha256: string; size: number; label?: string }> }
const shippedTool = (name: string): string | undefined => ENGINE_BINARIES.find((pin) => pin.name === name)?.tool;
export function stagingPin(name: string, tag: string, target: StagingTarget): EngineBinaryPin {
  const base = ENGINE_BINARIES.find((pin) => pin.name === name);
  const tool = base?.tool ?? (name === "splash-chat" ? "engine/splash" : undefined);
  return {
    id: `${name}-${tag}`, name, tag, platform: process.platform as "darwin" | "win32", arch: process.arch as "arm64" | "x64",
    requiresNvidia: target.requires?.includes("nvidia") ?? false, label: `${name} ${tag}`,
    archive: { label: `${name} ${tag}`, url: target.url, sha256: target.sha256, approxBytes: target.size },
    // The binary's name inside the archive is the engine's own (mlx-serve), read from the shipped pin of the same name.
    ...(tool ? { tool } : {}),
    ...(target.extra?.length ? { extraArchives: target.extra.map((archive) => ({ label: archive.label ?? `${name} ${tag} extra`, url: archive.url, sha256: archive.sha256, approxBytes: archive.size })) } : {}),
    verified: true,
  };
}
/** How an update's swap treats the chat role: drained and restarted on
 * the new build when the engine is the one the setting chose; a chat
 * engine not chosen is not the chat role's process, so its link moves
 * with nothing drained and nothing restarted that could prove the build
 * (the proof comes when it is chosen). */
export function updateSwapOptions(name: string): EngineSwapOptions {
  const runsChat = CHAT_ENGINES.includes(name as ChatEngine) ? chatEngine() === name : true;
  if (!runsChat) return { emitEvents: false };
  return { drain: () => stopRole(PRIMARY_ROLE, "Draining for an engine update.", "engine-update-drain"), postLoadCheck: async () => { await restartRole(PRIMARY_ROLE, "engine-update-postload"); await getProcess(PRIMARY_ROLE); void warmUp("engine-update").catch(() => {}); return true; }, emitEvents: false };
}
async function stageAndSwap(name: string, tag: string, target: StagingTarget): Promise<void> {
  await ensureEngine(stagingPin(name, tag, target), undefined, { activate: false });
  await swapEngine(name, tag, updateSwapOptions(name));
}
let engineUpdateRunner: EngineUpdateRunner = stageAndSwap;
export function setEngineUpdateRunnerForTests(value: EngineUpdateRunner): void { engineUpdateRunner = value; }
export function resetEngineUpdateRunnerForTests(): void { engineUpdateRunner = stageAndSwap; }
export async function applyAvailableEngineUpdate(): Promise<{ tag: string; previous: string | null } | null> {
  const endUpdate = beginUpdate();
  try {
  const target = pendingEngineUpdate("llama-server"); if (!target) return null;
  const previous = currentEngine("llama-server");
  await engineUpdateRunner("llama-server", target.tag, { url: target.url, sha256: target.sha256, size: target.size, requires: target.requires, extra: target.extra });
  return { tag: target.tag, previous };
  } finally { endUpdate(); }
}

const isReady = (name: string, tag: string): boolean => existsSync(join(engineTagRoot(name, tag), ENGINE_READY_MARKER));
function relink(name: string, tag: string): void {
  const current = engineCurrentPath(name);
  mkdirSync(resolve(current, ".."), { recursive: true, mode: 0o700 });
  try { unlinkSync(current); } catch { /* No link to replace. */ }
  symlinkSync(tag, current);
}
/** Boot: an engine swap that a crash cut off is finished or undone before anything launches, so the engine that runs is a complete build.
 * - a swap journal: the link goes back to the build it came from (or, for a first install, to the build it was moving to when that one finished installing);
 * - a `current` link that names a build that never finished installing goes to the remembered previous build;
 * - a staged build that never finished (no ready marker, not linked) is removed with its partial files.
 * Only the chat engines the Stack installs, and any engine a swap has touched, are swept; the runtimes other components keep under the same root are theirs. A failed-swap alert is cleared only when this sweep put a working build back. */
export function sweepEngineSwaps(): Array<{ name: string; action: string }> {
  const settled: Array<{ name: string; action: string }> = [];
  const journals = new Map<string, { from: string | null; to: string }>();
  for (const row of db.select().from(meta).all()) {
    const found = row.key.match(/^engines\.(.+)\.swap$/);
    if (!found) continue;
    try { journals.set(found[1]!, JSON.parse(row.value) as { from: string | null; to: string }); } catch { /* Unreadable: nothing to settle. */ }
    db.delete(meta).where(eq(meta.key, row.key)).run();
  }
  // An engine a swap has touched also has a remembered previous build; nothing else writes that key.
  const swapped = db.select().from(meta).all().flatMap((row) => { const found = row.key.match(/^engines\.(.+)\.previous$/); return found ? [found[1]!] : []; });
  const names = new Set([...ENGINE_BINARIES.map((pin) => pin.name), ...journals.keys(), ...swapped]);
  for (const name of names) {
    const journal = journals.get(name);
    let current = currentEngineTag(name);
    let action: string | null = null;
    if (journal) {
      const target = journal.from && isReady(name, journal.from) ? journal.from : !journal.from && isReady(name, journal.to) ? journal.to : null;
      if (target && current !== target) { relink(name, target); current = target; action = journal.from ? `swap to ${journal.to} undone, back on ${target}` : `first install of ${target} finished`; }
    }
    if (!action && current && !isReady(name, current)) {
      const back = previousEngine(name);
      if (back && isReady(name, back)) { relink(name, back); current = back; action = `${current} never finished installing, back on ${back}`; }
    }
    const root = join(engineTagRoot(name, "x"), "..");
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === current || isReady(name, entry.name)) continue;
        rmSync(join(root, entry.name), { recursive: true, force: true });
        settled.push({ name, action: `partial build ${entry.name} removed` });
      }
    }
    if (action) {
      settled.push({ name, action });
      resolveHealth(failedSwapCode(name));
      bumpStackGeneration(`engine ${name} swap settled at boot`);
    }
  }
  return settled;
}
