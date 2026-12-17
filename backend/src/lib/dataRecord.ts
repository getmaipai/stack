// DATA-LOCATION-STACK (home docs/dev.md "DATA-LOCATION", "The Stack" under
// (c), and (b) "a missing disk at boot"): where each of the Stack's data
// classes is, read from the Stack's own record. The record is
// `~/.maipai/stack/data-location.json`, beside the Stack's lock, for the
// account the Stack runs as (`STACK_DATA_LOCATION_PATH` overrides it, the
// way tests and a scripted install need). Only the Stack writes it: the
// one-time adoption below, and the mover (lib/dataMove.ts).
//
// The record belongs to the install whose `STACK_DATA_DIR` it names as
// `productRoot`; any other data folder (a test run, a second checkout) reads
// it as someone else's and keeps today's layout. With a record, every class
// folder must carry its own marker: a missing `stack-state` refuses to start,
// any other missing class is blocked (never created, see lib/classGuard.ts)
// and raises a health item (lib/dataHealth.ts).
//
// This file imports nothing from lib/paths.ts: paths.ts imports this.
import { existsSync, lstatSync, mkdirSync, rmSync, statSync } from "@/lib/fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import {
  checkFolderMarker,
  classGeneration,
  dataLocationPath,
  folderMarkerPath,
  isRecordOwnedBy,
  readDataLocation,
  readFolderMarker,
  resolveClassLocation,
  writeDataLocation,
  writeFolderMarker,
  type ClassPathSource,
  type DataLocation,
} from "@maipai/core/src/dataLocation";
import { DATA_CLASSES, dataClassById } from "@/lib/dataClasses";
import { setBlockedClassFolders } from "@/lib/classGuard";
import { volumeReadyFor } from "@/lib/volumeGuard";

export const KNOWN_CLASS_IDS = DATA_CLASSES.map((c) => c.id);
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface StackLocations {
  /** The install's own data folder (`STACK_DATA_DIR`): the record's owner and the default root. */
  defaultRoot: string;
  recordPath: string;
  /** The record, only when this install owns it. */
  record: DataLocation | null;
  /** Another install's root, when the record on this account is theirs. */
  foreignRoot?: string;
  /** Why the record could not be read; the Stack refuses to start. */
  error?: string;
}

export interface ClassStatus {
  id: string;
  title: string;
  path: string;
  source: ClassPathSource;
  generation: number;
  ok: boolean;
  /** Why the folder may not be used (core's `checkFolderMarker` reasons). */
  reason?: string;
}

/** The Stack's record path. `STACK_DATA_LOCATION_PATH` overrides it; Home's own override never applies here. */
export function stackRecordPath(env: Record<string, string | undefined> = process.env): string {
  return dataLocationPath("stack", { env: { ...env, MAIPAI_DATA_LOCATION_PATH: env.STACK_DATA_LOCATION_PATH } });
}

/** Reads only: creates and writes nothing. */
export function resolveStackLocations(input: { defaultRoot: string; recordPath: string }): StackLocations {
  const locations: StackLocations = { defaultRoot: input.defaultRoot, recordPath: input.recordPath, record: null };
  try {
    const record = readDataLocation(input.recordPath, { knownClassIds: KNOWN_CLASS_IDS });
    if (record && isRecordOwnedBy(record, input.defaultRoot)) locations.record = record;
    else if (record) locations.foreignRoot = record.productRoot;
  } catch (err) {
    locations.error = err instanceof Error ? err.message : String(err);
  }
  return locations;
}

export function locateStackClass(locations: StackLocations, id: string): { path: string; source: ClassPathSource } {
  return resolveClassLocation(dataClassById(id), { record: locations.record, defaultRoot: locations.defaultRoot });
}

/** Every class, where it is and whether it may be used. Reads only. Without a
 * record nothing is recorded, so every class keeps today's layout. */
export function checkStackClasses(locations: StackLocations): ClassStatus[] {
  const record = locations.record;
  return DATA_CLASSES.map((cls) => {
    const { path, source } = locateStackClass(locations, cls.id);
    const generation = record ? classGeneration(record, cls.id) : 1;
    const base = { id: cls.id, title: cls.title, path, source, generation };
    if (!record) return { ...base, ok: true };
    // A drive that has not answered its latest probe is treated as unplugged, never read from the main thread.
    if (!volumeReadyFor(path)) return { ...base, ok: false, reason: "missing-folder" };
    const check = checkFolderMarker(path, { class: cls.id, householdFolderId: record.householdFolderId, generation });
    return check.ok ? { ...base, ok: true } : { ...base, ok: false, reason: check.reason };
  });
}

/** The Stack must not start: its state folder is not the recorded one, or the record cannot be read. */
export class StackStartRefusedError extends Error {
  readonly code = "stack-start-refused";
  constructor(message: string) { super(message); this.name = "StackStartRefusedError"; }
}

/** The boot step: throws StackStartRefusedError for a bad record or a missing
 * `stack-state`, blocks every other missing class folder (never created),
 * and returns every class's status. Creates nothing. */
export function bootStackClasses(locations: StackLocations): ClassStatus[] {
  if (locations.error) {
    throw new StackStartRefusedError(
      `Refusing to start: the Stack's location record at ${locations.recordPath} cannot be read (${locations.error}). ` +
        `Nothing was created or changed. Put the record back from a backup, or remove it to start from ${locations.defaultRoot}.`,
    );
  }
  const statuses = checkStackClasses(locations);
  for (const status of statuses) {
    if (status.ok || dataClassById(status.id).whenMissing !== "hold") continue;
    throw new StackStartRefusedError(
      `Refusing to start: the folder for ${status.title.toLowerCase()} at ${status.path} cannot be used (${status.reason}). ` +
        `Nothing was created or changed. Reconnect the drive that holds it, or put the folder back, then start the Stack again.`,
    );
  }
  setBlockedClassFolders(statuses.filter((s) => !s.ok).map((s) => ({ classId: s.id, path: s.path, reason: s.reason ?? "unavailable" })));
  return statuses;
}

/** A ULID: the record and the markers require that shape. */
export function newUlid(now = Date.now()): string {
  let time = now;
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = ULID_ALPHABET[time % 32] + head;
    time = Math.floor(time / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i++) tail += ULID_ALPHABET[Math.floor(Math.random() * 32)];
  return head + tail;
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export interface AdoptContext {
  env?: Record<string, string | undefined>;
  /** The account's own record path (tests). Default: `~/.maipai/stack/data-location.json`. */
  accountRecordPath?: string;
}

/** The account's record belongs to the installed service. A build-verify,
 * proof, test or checkout run must not claim it: the real Stack would then
 * read it as someone else's and never record its own folders. A record path
 * named explicitly is the caller's own. */
export function mayRecordAccount(locations: StackLocations, context: AdoptContext = {}): boolean {
  const env = context.env ?? process.env;
  if (locations.recordPath !== (context.accountRecordPath ?? dataLocationPath("stack", { env: {} }))) return true;
  const root = resolve(locations.defaultRoot);
  if ([tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].some((dir) => root.startsWith(resolve(dir) + sep))) return false;
  if (env.XPC_SERVICE_NAME === (env.STACK_SERVICE_LABEL ?? "com.maipai.stack")) return true; // launchd
  return process.platform === "linux" && !!env.INVOCATION_ID; // systemd
}

/** A link whose target is not there (its drive unplugged): nothing may be created through it. */
function isDanglingLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink() && !existsSync(path); } catch { return false; }
}

/** The one-time adoption of an existing install: every class folder under the
 * root gets its marker (generation 1), then the record is written, so from
 * the next boot on a missing folder is noticed instead of created. Only on
 * the install's own default layout: a missing root, another install's
 * record, or a folder that already carries a marker stops it and nothing is
 * written. Returns the record, or null when it did nothing. */
export function adoptStackRecord(locations: StackLocations, now = new Date(), context: AdoptContext = {}): DataLocation | null {
  if (locations.record || locations.foreignRoot || locations.error) return null;
  if (!mayRecordAccount(locations, context)) return null;
  const root = locations.defaultRoot;
  if (!isDirectory(root)) return null;
  const folders = DATA_CLASSES.map((cls) => ({ id: cls.id, path: locateStackClass(locations, cls.id).path }));
  for (const folder of folders) {
    if (isDanglingLink(folder.path)) return null; // try again at the next start
    let marker;
    try { marker = existsSync(folder.path) ? readFolderMarker(folder.path) : null; } catch { return null; }
    // A marker already there belongs to a record this account no longer has, or to another install: never claim it.
    if (marker) return null;
  }
  const householdFolderId = newUlid(now.getTime());
  const marked: string[] = [];
  try {
    for (const folder of folders) {
      // Under the install's own root, on the disk the root is on: today's layout creates these folders anyway.
      if (!existsSync(folder.path)) mkdirSync(folder.path, { recursive: true, mode: 0o700 });
      writeFolderMarker(folder.path, { product: "stack", class: folder.id, householdFolderId, generation: 1, now });
      marked.push(folder.path);
    }
    const record: DataLocation = {
      schema: 2,
      productRoot: root,
      householdFolderId,
      root: { path: root },
      classes: {},
      writtenAt: now.toISOString(),
      writtenBy: "adopt",
      move: null,
    };
    writeDataLocation(locations.recordPath, record, { knownClassIds: KNOWN_CLASS_IDS });
    locations.record = record;
    return record;
  } catch (error) {
    // Markers with no record would stop every later adoption.
    for (const path of marked) rmSync(folderMarkerPath(path), { force: true });
    throw error;
  }
}
