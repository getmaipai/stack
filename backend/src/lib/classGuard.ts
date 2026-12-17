// DATA-LOCATION-STACK: never create a folder for a recorded class whose
// marker is missing. The boot check (lib/dataRecord.ts) names every class
// folder that is not the recorded one right now (a drive unplugged, a folder
// moved by hand, another household's marker); this module remembers them,
// and `@/lib/fs` asks it before every synchronous call that takes a path. A
// call on such a folder, or anything under it, fails at once with ENOENT, the
// same as an unplugged drive, so a `mkdirSync(..., { recursive: true })`
// anywhere in the Stack can never make an empty folder on the wrong disk. It
// has no imports from the rest of the Stack: the fs wrapper depends on it.
import { resolve, sep } from "node:path";

export interface BlockedClassFolder { classId: string; path: string; reason: string }

let blocked: BlockedClassFolder[] = [];

/** Replaces the set of class folders that must not be touched. */
export function setBlockedClassFolders(folders: Iterable<BlockedClassFolder>): void {
  blocked = [...folders].map((f) => ({ ...f, path: resolve(f.path) }));
}

export function blockedClassFolders(): readonly BlockedClassFolder[] { return blocked; }

/** The blocked class folder holding this path, or null. */
export function blockedClassFor(path: string): BlockedClassFolder | null {
  if (blocked.length === 0) return null;
  const full = resolve(path);
  for (const folder of blocked) if (full === folder.path || full.startsWith(folder.path + sep)) return folder;
  return null;
}

export class ClassFolderMissingError extends Error {
  readonly code = "ENOENT";
  readonly errno = -2;
  readonly syscall: string;
  readonly path: string;
  readonly classId: string;
  constructor(syscall: string, path: string, folder: BlockedClassFolder) {
    super(`ENOENT: the ${folder.classId} folder at ${folder.path} is not available (${folder.reason}); nothing was created (${syscall} '${path}')`);
    this.name = "ClassFolderMissingError"; this.syscall = syscall; this.path = path; this.classId = folder.classId;
  }
}

/** Throws ClassFolderMissingError when the path is inside a blocked class folder. */
export function assertClassFolderReady(syscall: string, path: string): void {
  const folder = blockedClassFor(path);
  if (folder) throw new ClassFolderMissingError(syscall, path, folder);
}
