// DATA-LOCATION-STACK (home docs/dev.md "DATA-LOCATION" (c), "The Stack"):
// list the Stack's classes and where they are, and move one of its online
// classes (`stack-models`, `stack-engines`) or its empty class (`stack-logs`)
// to another folder on Home's request. The same steps as Home's mover
// (home backend/src/lib/dataMove.ts) with the same core helpers: every step
// recorded in the Stack's record before it starts, a verified copy that
// keeps hard links and relative symlinks, the marker with generation + 1,
// the record switch as the one commit point, the old folder retired (never
// deleted here). Its offline class, `stack-state`, needs the Stack stopped
// and is refused for now.
//
// The copy runs while the Stack serves. The folder constants are read at
// start-up, so engines use the new folder from the next start: the result
// says `restartNeeded`, and until then the running Stack keeps reading the
// old copy, which stays whole.
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, statfsSync } from "@/lib/fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  classGeneration,
  readFolderMarker,
  resolveClassLocation,
  retireFolderMarker,
  writeDataLocation,
  writeFolderMarker,
  type DataLocation,
} from "@maipai/core/src/dataLocation";
import { copyVerified, verifyAgainstManifest } from "@maipai/core/src/copyVerified";
import { DATA_CLASSES, dataClassById } from "@/lib/dataClasses";
import { checkStackClasses, KNOWN_CLASS_IDS, locateStackClass, newUlid, type StackLocations } from "@/lib/dataRecord";

const GB = 1_000_000_000;
/** Free space a move asks of its target on top of the bytes it copies: ten percent for growth, two gigabytes of headroom. */
const HEADROOM_PERCENT = 10;
const HEADROOM_BYTES = 2 * GB;
const STAGING_PREFIX = ".maipai-move-";

export type MoveStage = "planned" | "copying" | "verified" | "switched" | "healthy" | "deleting-old";
/** A test hook: throws to simulate a kill at that point. */
export type MoveFault = (point: "planned" | "copying" | "copied" | "placed" | "verified" | "switched", classId: string) => void;

export interface StackMoveRequest { classId: string; to: string }
export interface StackMoveSeams {
  /** Free bytes at a folder (tests). Default: the filesystem's own count. */
  freeBytes?: (path: string) => number;
  fault?: MoveFault;
  /** Called before the switch so nothing reads a half-moved class (the Stack unloads the roles that use it). */
  beforeSwitch?: (classId: string) => Promise<void> | void;
  now?: () => Date;
}
export interface StackMovePreflight { ok: boolean; problems: string[]; classId: string; from: string; to: string; bytes: number; mode: "copy" | "empty" }
export interface StackMoveResult { moveId: string; classId: string; from: string; to: string; mode: "copy" | "empty"; stages: MoveStage[]; restartNeeded: boolean }

export interface ClassLocationRow {
  id: string;
  title: string;
  help: string;
  level: string;
  path: string;
  source: "env" | "record" | "default";
  generation: number;
  available: boolean;
  reason: string | null;
  move: string;
  refetch: boolean;
}
export interface StackLocationsView {
  recorded: boolean;
  record_path: string;
  root: string;
  classes: ClassLocationRow[];
  move: DataLocation["move"];
}

function isDirectory(path: string): boolean { try { return statSync(path).isDirectory(); } catch { return false; } }
function isInside(parent: string, child: string): boolean { return child === parent || child.startsWith(parent + sep); }
function folderBytes(path: string): number {
  let total = 0;
  const walk = (p: string): void => {
    let st; try { st = statSync(p, { throwIfNoEntry: false }); } catch { return; }
    if (!st) return;
    if (st.isDirectory()) { for (const name of readdirSync(p)) walk(join(p, name)); } else total += st.size;
  };
  walk(path);
  return total;
}
function defaultFreeBytes(path: string): number { const s = statfsSync(path); return Number(s.bavail) * Number(s.bsize); }
function nearestExisting(path: string): string { let p = path; while (!existsSync(p) && dirname(p) !== p) p = dirname(p); return p; }
const titleOf = (id: string): string => dataClassById(id).title.toLowerCase();

function requireRecord(locations: StackLocations): DataLocation {
  if (!locations.record) throw new Error("The Stack has no location record yet. Start it once so it records its folders, then try the move again.");
  return locations.record;
}
function saveRecord(locations: StackLocations, change: (record: DataLocation) => void, now: Date): DataLocation {
  const next = structuredClone(requireRecord(locations));
  change(next);
  next.writtenAt = now.toISOString();
  next.writtenBy = "move";
  writeDataLocation(locations.recordPath, next, { knownClassIds: KNOWN_CLASS_IDS });
  locations.record = next;
  return next;
}
function setState(locations: StackLocations, classId: string, state: MoveStage, now: Date): void {
  saveRecord(locations, (r) => { const step = r.move?.steps.find((s) => s.class === classId); if (step) step.state = state; }, now);
}
export function stagingPath(moveId: string, classId: string, to: string): string { return join(dirname(to), `${STAGING_PREFIX}${moveId}-${classId}`); }

/** Where every class is now, whether it is usable, and the move in progress. */
export function describeLocations(locations: StackLocations): StackLocationsView {
  const statuses = checkStackClasses(locations);
  return {
    recorded: !!locations.record,
    record_path: locations.recordPath,
    root: locations.record?.root.path ?? locations.defaultRoot,
    classes: statuses.map((s) => {
      const cls = dataClassById(s.id);
      return { id: s.id, title: cls.title, help: cls.help, level: cls.level, path: s.path, source: s.source, generation: s.generation, available: s.ok, reason: s.reason ?? null, move: cls.move, refetch: cls.refetch };
    }),
    move: locations.record?.move ?? null,
  };
}

/** Every check before anything is touched. Reads only. */
export function preflightStackMove(locations: StackLocations, request: StackMoveRequest, seams: StackMoveSeams = {}): StackMovePreflight {
  const problems: string[] = [];
  const cls = DATA_CLASSES.find((c) => c.id === request.classId);
  const to = isAbsolute(request.to) ? resolve(request.to) : request.to;
  const empty = { ok: false, problems, classId: request.classId, from: "", to, bytes: 0, mode: "copy" as const };
  if (!cls) { problems.push(`There is no Stack data class called ${request.classId}. Pick one from the Storage page.`); return empty; }
  if (!locations.record) { problems.push("The Stack has no location record yet. Start it once so it records its folders, then try the move again."); return empty; }
  if (cls.move === "offline") { problems.push(`${cls.title} moves only while the Stack is stopped, and that move is not available yet. Nothing was changed.`); return empty; }
  if (locations.record.move?.steps.some((s) => s.state !== "healthy" && s.state !== "switched")) problems.push("Another move is under way. Wait for it to finish, then try again.");
  if (!isAbsolute(request.to)) problems.push(`Choose a full folder path for ${titleOf(cls.id)}, starting at the top of the drive.`);
  const status = checkStackClasses(locations).find((s) => s.id === cls.id)!;
  const from = resolve(status.path);
  const mode = cls.move === "empty" ? "empty" as const : "copy" as const;
  const result = { ok: false, problems, classId: cls.id, from, to, bytes: 0, mode };
  if (problems.length) return result;
  if (!status.ok) problems.push(`The ${titleOf(cls.id)} folder at ${from} is not available (${status.reason}). Plug its drive back in before moving it.`);
  if (to === from) problems.push(`${cls.title} is already at ${to}. Choose another folder.`);
  else if (isInside(from, to) || isInside(to, from)) problems.push(`The new folder for ${titleOf(cls.id)} cannot be inside the old one, or hold it. Choose a folder beside it.`);
  // Back to its own default place under the root is allowed; anywhere else inside another class's folder is not.
  const home = resolve(resolveClassLocation(cls, { record: null, defaultRoot: locations.record.root.path }).path);
  for (const other of DATA_CLASSES) {
    if (other.id === cls.id || to === home) continue;
    const otherPath = resolve(locateStackClass(locations, other.id).path);
    if (isInside(otherPath, to) || isInside(to, otherPath)) problems.push(`The new folder overlaps the ${titleOf(other.id)} folder at ${otherPath}. Choose a folder of its own.`);
  }
  if (existsSync(to) && (!isDirectory(to) || readdirSync(to).length > 0)) problems.push(`There is already something at ${to}. Choose an empty folder or one that does not exist yet.`);
  if (!isDirectory(dirname(to))) problems.push(`The folder ${dirname(to)} does not exist. Plug in the drive, or create the folder that will hold ${titleOf(cls.id)}, then try again.`);
  if (problems.length) return result;
  const bytes = mode === "empty" ? 0 : folderBytes(from);
  const need = bytes + Math.ceil(bytes * HEADROOM_PERCENT / 100) + (mode === "empty" ? 0 : HEADROOM_BYTES);
  const free = (seams.freeBytes ?? defaultFreeBytes)(nearestExisting(dirname(to)));
  if (free < need) problems.push(`There is not enough free space at ${dirname(to)}: ${titleOf(cls.id)} needs about ${Math.ceil(need / GB)} GB. Free up space or choose another drive.`);
  return { ...result, ok: problems.length === 0, bytes };
}

/** Moves one class. Refuses anything preflight refuses; a fault hook throws to simulate a kill, and recoverStackMove() settles what it left. */
export async function runStackMove(locations: StackLocations, request: StackMoveRequest, seams: StackMoveSeams = {}): Promise<StackMoveResult> {
  const now = () => (seams.now ?? (() => new Date()))();
  const pre = preflightStackMove(locations, request, seams);
  if (!pre.ok) throw new Error(`The move was refused: ${pre.problems.join(" ")}`);
  const { classId, from, to, mode } = pre;
  const before = requireRecord(locations);
  const moveId = newUlid();
  const previous = structuredClone(before.classes[classId] ?? { path: null, generation: 1 });
  const generation = classGeneration(before, classId) + 1;
  const staging = stagingPath(moveId, classId, to);
  const stages: MoveStage[] = [];

  saveRecord(locations, (r) => { r.move = { id: moveId, bootAttempts: 0, steps: [{ class: classId, from, to, mode: dataClassById(classId).move, staging, state: "planned", previous }] }; }, now());
  stages.push("planned"); seams.fault?.("planned", classId);

  setState(locations, classId, "copying", now());
  stages.push("copying"); seams.fault?.("copying", classId);
  try {
    if (mode === "copy") {
      const manifest = await copyVerified(from, staging);
      const mismatches = await verifyAgainstManifest(staging, manifest);
      if (mismatches.length) throw new Error(`The copy of ${titleOf(classId)} did not match the original (${mismatches.map((m) => `${m.path} ${m.reason}`).join("; ")}). The original is untouched; try again.`);
    } else {
      mkdirSync(staging, { recursive: false, mode: 0o700 });
    }
  } catch (error) {
    // A copy that failed leaves nothing behind: no staging folder, no move record, so the move can be tried again.
    rmSync(staging, { recursive: true, force: true });
    saveRecord(locations, (r) => { r.move = null; }, now());
    throw error;
  }
  seams.fault?.("copied", classId);
  // The staging marker replaces the copied one: generation + 1 and this move's id.
  writeFolderMarker(staging, { product: "stack", class: classId, householdFolderId: before.householdFolderId, generation, moveId, now: now() });
  if (existsSync(to)) rmdirSync(to); // preflight proved it an empty folder; rmdir removes only an empty one
  renameSync(staging, to);
  seams.fault?.("placed", classId);
  setState(locations, classId, "verified", now());
  stages.push("verified"); seams.fault?.("verified", classId);

  await seams.beforeSwitch?.(classId);
  saveRecord(locations, (r) => {
    r.classes[classId] = { path: to, generation };
    const step = r.move!.steps.find((s) => s.class === classId)!;
    step.state = "switched"; step.staging = null;
  }, now());
  stages.push("switched"); seams.fault?.("switched", classId);

  const oldMarker = (() => { try { return readFolderMarker(from); } catch { return null; } })();
  if (oldMarker && oldMarker.class === classId && oldMarker.householdFolderId === before.householdFolderId && !oldMarker.retired) {
    retireFolderMarker(from, { movedTo: to, moveId, now: now() });
  }
  return { moveId, classId, from, to, mode, stages, restartNeeded: true };
}

export interface RecoverResult { actions: string[] }

/** At start-up, before anything reads a moved class: a step cut off before
 * its switch is abandoned (this move's own staging folder goes, a placed
 * target stamped with this move's id goes while the original is still
 * whole); a switched step is proven by this start and marked healthy, and
 * its old folder is retired if the cut came before that. */
export function recoverStackMove(locations: StackLocations, now = new Date()): RecoverResult {
  const actions: string[] = [];
  const record = locations.record;
  if (!record?.move) return { actions };
  const move = record.move;
  for (const step of move.steps) {
    if (step.state === "healthy" || step.state === "deleting-old") continue;
    if (step.state === "switched") {
      const old = (() => { try { return readFolderMarker(step.from); } catch { return null; } })();
      if (old && old.class === step.class && old.householdFolderId === record.householdFolderId && !old.retired) {
        retireFolderMarker(step.from, { movedTo: step.to, moveId: move.id, now });
        actions.push(`retired the old ${step.class} folder at ${step.from}`);
      }
      setState(locations, step.class, "healthy", now);
      actions.push(`${step.class} now lives at ${step.to}`);
      continue;
    }
    const staging = stagingPath(move.id, step.class, step.to);
    if (existsSync(staging)) { rmSync(staging, { recursive: true, force: true }); actions.push(`removed the unfinished copy at ${staging}`); }
    const placed = (() => { try { return readFolderMarker(step.to); } catch { return null; } })();
    if (placed?.moveId === move.id && isDirectory(step.from)) { rmSync(step.to, { recursive: true, force: true }); actions.push(`removed the unswitched copy at ${step.to}`); }
    actions.push(`abandoned the move of ${step.class}; it stays at ${step.from}`);
  }
  const unfinished = move.steps.filter((s) => s.state !== "switched" && s.state !== "healthy" && s.state !== "deleting-old");
  if (unfinished.length) {
    saveRecord(locations, (r) => {
      const kept = r.move!.steps.filter((s) => !unfinished.some((u) => u.class === s.class));
      r.move = kept.length ? { ...r.move!, steps: kept } : null;
    }, now);
  }
  return { actions };
}
