// VOLUME-STALL-01: the Stack's one file-system module. It is node:fs with
// every synchronous call that takes a path routed through the volume
// guard first: on a removable or network drive that has not answered its
// latest probe (asleep, unplugged, or held by a macOS permission prompt)
// the call fails at once with ENOENT, as for an unplugged drive, instead
// of freezing the only JavaScript thread. Paths on the system disk pass
// straight through, at the cost of a few string comparisons. Source files
// import from here, never from "node:fs" (the gate's fs-import check
// enforces it); the async APIs are re-exported unchanged, since they run
// off the main thread already.
import * as nodeFs from "node:fs";
import { fileURLToPath } from "node:url";
import { assertVolumeReady, volumeReadyFor } from "@/lib/volumeGuard";
import { assertClassFolderReady, blockedClassFor } from "@/lib/classGuard";

// Calls that take no path (an open descriptor, a stream that opens off the main thread) pass through. Listed one by one: `export * from
// "node:fs"` compiles but fails at run time in a `bun build --compile` binary ("node_fs is not defined", Bun 1.4.3).
export type { Dirent, PathLike, Stats, StatSyncOptions, WriteStream, ReadStream } from "node:fs";
export const constants = nodeFs.constants;
export const promises = nodeFs.promises;
export const createReadStream = nodeFs.createReadStream;
export const createWriteStream = nodeFs.createWriteStream;
export const closeSync = nodeFs.closeSync;
export const fstatSync = nodeFs.fstatSync;
export const fsyncSync = nodeFs.fsyncSync;
export const ftruncateSync = nodeFs.ftruncateSync;
export const readSync = nodeFs.readSync;
export const writeSync = nodeFs.writeSync;

function pathOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : null;
  if (Buffer.isBuffer(value)) return value.toString();
  return null; // a file descriptor: the file is open already
}
function check(syscall: string, args: unknown[], positions: number[]): void {
  for (const position of positions) { const path = pathOf(args[position]); if (path) { assertClassFolderReady(syscall, path); assertVolumeReady(syscall, path); } }
}
type Fs = typeof nodeFs;
// The node:fs function is looked up on every call, not captured once, so a test that spies on node:fs still sees the calls made through here.
function guarded<K extends keyof Fs>(syscall: string, name: K, positions: number[] = [0]): Fs[K] {
  return ((...args: unknown[]) => { check(syscall, args, positions); return (nodeFs[name] as (...rest: unknown[]) => unknown)(...args); }) as Fs[K];
}
const quiet = (options: unknown): boolean => typeof options === "object" && options !== null && (options as { throwIfNoEntry?: boolean }).throwIfNoEntry === false;

export const existsSync: typeof nodeFs.existsSync = (path) => { const value = pathOf(path); if (value && (blockedClassFor(value) || !volumeReadyFor(value))) return false; return nodeFs.existsSync(path); };
export const statSync = ((path: nodeFs.PathLike, options?: nodeFs.StatSyncOptions) => {
  const value = pathOf(path); if (value && blockedClassFor(value)) { if (quiet(options)) return undefined; assertClassFolderReady("stat", value); }
  if (value && !volumeReadyFor(value)) { if (quiet(options)) return undefined; assertVolumeReady("stat", value); }
  return nodeFs.statSync(path, options);
}) as typeof nodeFs.statSync;
export const lstatSync = ((path: nodeFs.PathLike, options?: nodeFs.StatSyncOptions) => {
  const value = pathOf(path); if (value && blockedClassFor(value)) { if (quiet(options)) return undefined; assertClassFolderReady("lstat", value); }
  if (value && !volumeReadyFor(value)) { if (quiet(options)) return undefined; assertVolumeReady("lstat", value); }
  return nodeFs.lstatSync(path, options);
}) as typeof nodeFs.lstatSync;
export const accessSync = guarded("access", "accessSync");
export const appendFileSync = guarded("open", "appendFileSync");
export const chmodSync = guarded("chmod", "chmodSync");
export const chownSync = guarded("chown", "chownSync");
export const copyFileSync = guarded("copyfile", "copyFileSync", [0, 1]);
export const cpSync = guarded("cp", "cpSync", [0, 1]);
export const linkSync = guarded("link", "linkSync", [0, 1]);
export const lutimesSync = guarded("lutimes", "lutimesSync");
export const mkdirSync = guarded("mkdir", "mkdirSync");
export const mkdtempSync = guarded("mkdtemp", "mkdtempSync");
export const opendirSync = guarded("opendir", "opendirSync");
export const openSync = guarded("open", "openSync");
export const readdirSync = guarded("scandir", "readdirSync");
export const readFileSync = guarded("open", "readFileSync");
export const readlinkSync = guarded("readlink", "readlinkSync");
export const realpathSync = Object.assign(guarded("realpath", "realpathSync"), { native: (...args: Parameters<typeof nodeFs.realpathSync.native>) => { check("realpath", args, [0]); return nodeFs.realpathSync.native(...args); } }) as typeof nodeFs.realpathSync;
export const renameSync = guarded("rename", "renameSync", [0, 1]);
export const rmdirSync = guarded("rmdir", "rmdirSync");
export const rmSync = guarded("rm", "rmSync");
export const statfsSync = guarded("statfs", "statfsSync");
export const symlinkSync = guarded("symlink", "symlinkSync", [1]);
export const truncateSync = guarded("open", "truncateSync");
export const unlinkSync = guarded("unlink", "unlinkSync");
export const utimesSync = guarded("utime", "utimesSync");
export const writeFileSync = guarded("open", "writeFileSync");
export const watch = guarded("watch", "watch");
export const watchFile = guarded("watch", "watchFile");

export default { constants, promises, createReadStream, createWriteStream, closeSync, fstatSync, fsyncSync, ftruncateSync, readSync, writeSync, existsSync, statSync, lstatSync, accessSync, appendFileSync, chmodSync, chownSync, copyFileSync, cpSync, linkSync, lutimesSync, mkdirSync, mkdtempSync, opendirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync, watch, watchFile };
