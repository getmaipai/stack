import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync, renameSync, rmSync } from "@/lib/fs";
import { dirname, join, relative } from "node:path";
import { putBlob, sha256OfPath } from "@/lib/store/blobs";
import { hfBlobsRoot, hfRefsRoot, hfRepoRoot, hfRepoName, hfSnapshotsRoot } from "@/lib/store/layout";

export interface HfFileInput {
  repo: string;
  revision: string;
  filePath: string;
  sourcePath?: string;
  bytes?: Uint8Array;
  digest?: string;
  /** Move the source into the blob store instead of copying it, so a
   * large download is held once (the source must be under data/). */
  move?: boolean;
}

export interface HfCachedFile {
  repo: string;
  revision: string;
  filePath: string;
  path: string;
  digest: string;
  sizeBytes: number;
}

function writeBytes(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes);
}

export async function writeHfFile(input: HfFileInput): Promise<HfCachedFile> {
  if (!input.sourcePath && !input.bytes) throw new Error("writeHfFile needs sourcePath or bytes");
  const digest = input.digest?.toLowerCase() ?? (input.sourcePath ? await sha256OfPath(input.sourcePath) : requireDigest(input.bytes!));
  const blob = join(hfBlobsRoot(input.repo), digest);
  if (!existsSync(blob)) {
    if (input.sourcePath) {
      mkdirSync(dirname(blob), { recursive: true, mode: 0o700 });
      if (input.move) renameSync(input.sourcePath, blob);
      else writeBytes(blob, readFileSync(input.sourcePath));
    } else writeBytes(blob, input.bytes!);
  } else if (input.move && input.sourcePath && existsSync(input.sourcePath)) {
    // The blob is already held (a snapshot link was removed and the file
    // fetched again): the source is the duplicate, never kept beside it.
    rmSync(input.sourcePath, { force: true });
  }
  const snapshotPath = join(hfSnapshotsRoot(input.repo), input.revision, input.filePath);
  mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 });
  if (!existsSync(snapshotPath)) symlinkSync(relative(dirname(snapshotPath), blob), snapshotPath);
  const ref = join(hfRefsRoot(input.repo), "main");
  mkdirSync(dirname(ref), { recursive: true, mode: 0o700 });
  writeFileSync(ref, input.revision);
  return { repo: input.repo, revision: input.revision, filePath: input.filePath, path: snapshotPath, digest, sizeBytes: statSync(blob).size };
}

function requireDigest(bytes: Uint8Array): string {
  const digest = new Bun.CryptoHasher("sha256");
  digest.update(bytes);
  return digest.digest("hex");
}

export async function readHfFile(repo: string, revision: string, filePath: string): Promise<HfCachedFile | null> {
  const path = join(hfSnapshotsRoot(repo), revision, filePath);
  if (!existsSync(path)) return null;
  const real = Bun.file(path);
  const digest = await sha256OfPath(path);
  return { repo, revision, filePath, path, digest, sizeBytes: real.size };
}

export async function scanHfCache(root: string): Promise<HfCachedFile[]> {
  if (!existsSync(root)) return [];
  const results: HfCachedFile[] = [];
  for (const repoName of readdirSync(root)) {
    if (!repoName.startsWith("models--")) continue;
    const repoRoot = join(root, repoName);
    const revisionsRoot = join(repoRoot, "snapshots");
    if (!existsSync(revisionsRoot)) continue;
    const repo = repoName.slice("models--".length).replaceAll("--", "/");
    for (const revision of readdirSync(revisionsRoot)) {
      const revisionRoot = join(revisionsRoot, revision);
      const walk = async (dir: string): Promise<void> => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) await walk(path);
          else if (entry.isFile() || entry.isSymbolicLink()) {
            const filePath = relative(revisionRoot, path);
            results.push({ repo, revision, filePath, path, digest: await sha256OfPath(path), sizeBytes: statSync(path).size });
          }
        }
      };
      await walk(revisionRoot);
    }
  }
  return results;
}

export function isHfRepoName(value: string): boolean { return value.startsWith("models--") && value === hfRepoName(value.slice(8).replaceAll("--", "/")); }

/** Removes one file from the hub cache: its snapshot link, then its blob
 * unless another snapshot of the same repository still points at it, then
 * the repository folder once no snapshot file is left. Returns the bytes
 * freed (0 when nothing was there), so an uninstall can report them. */
export function releaseHfFile(repo: string, revision: string, filePath: string): number {
  const snapshot = join(hfSnapshotsRoot(repo), revision, filePath);
  let blob: string | null = null;
  try { blob = realpathSync(snapshot); } catch { /* a dangling or missing link */ }
  try { rmSync(snapshot, { force: true }); } catch { /* already gone */ }
  let freed = 0;
  if (blob && existsSync(blob) && !snapshotsPointAt(hfSnapshotsRoot(repo), blob)) {
    freed = statSync(blob).size;
    rmSync(blob, { force: true });
  }
  pruneEmptyDirs(hfSnapshotsRoot(repo));
  if (!hasSnapshotFiles(hfSnapshotsRoot(repo))) rmSync(hfRepoRoot(repo), { recursive: true, force: true });
  return freed;
}

function snapshotsPointAt(root: string, blob: string): boolean {
  if (!existsSync(root)) return false;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) { if (snapshotsPointAt(path, blob)) return true; continue; }
    try { if (lstatSync(path).isSymbolicLink() && realpathSync(path) === blob) return true; } catch { /* dangling */ }
  }
  return false;
}

function hasSnapshotFiles(root: string): boolean {
  if (!existsSync(root)) return false;
  return readdirSync(root, { withFileTypes: true }).some((entry) => entry.isDirectory() ? hasSnapshotFiles(join(root, entry.name)) : true);
}

function pruneEmptyDirs(root: string): void {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) { const path = join(root, entry.name); pruneEmptyDirs(path); if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true }); }
}
