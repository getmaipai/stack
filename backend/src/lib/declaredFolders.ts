// STORAGE-DECLARED-01: a program that keeps its own folders next to the Stack (MaiPai Home) tells the Stack where they are and
// what kind they are, and the Overview shows them as their own slices of the drive. The Stack knows no program's layout: it only
// stores the declaration, measures the folders in the background (never on a request) and says honestly when one cannot be read.
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "@/lib/fs";
import { isAbsolute, join } from "node:path";
import { dataDir, modelsDir } from "@/lib/paths";
import { engineRoot } from "@/lib/store/layout";
import { folderBytes } from "@/lib/storageUsage";

export type DeclaredKind = "data" | "backups";
export interface DeclaredFolder { id: string; label: string; path: string; kind: DeclaredKind }
export interface Declaration { owner: string; label: string; folders: DeclaredFolder[] }
export type MeasureState = "measuring" | "measured" | "partial" | "not_readable";
export interface Measure { bytes: number | null; state: MeasureState }
export interface Snapshot { at: number; stack: { models: number; engines: number; stackData: number }; folders: Map<string, Measure> }

const file = () => join(dataDir, "declared-folders.json");
let declarations: Declaration[] | null = null;
let snapshot: Snapshot | null = null;
let inflight: Promise<Snapshot> | null = null;
const TTL_MS = 10 * 60_000;

export class DeclarationError extends Error { constructor(message: string) { super(message); } }

export function listDeclarations(): Declaration[] {
  if (declarations) return declarations;
  try { declarations = JSON.parse(readFileSync(file(), "utf8")) as Declaration[]; } catch { declarations = []; }
  return declarations;
}

/** Replaces everything one owner declared before. An empty list removes the owner. */
export function declareFolders(input: Declaration): Declaration[] {
  for (const f of input.folders) if (!isAbsolute(f.path)) throw new DeclarationError(`"${f.path}" is not a full folder path. Send the absolute path, such as /Users/name/Home/data.`);
  const rest = listDeclarations().filter((d) => d.owner !== input.owner);
  declarations = input.folders.length ? [...rest, input] : rest;
  writeFileSync(file(), JSON.stringify(declarations));
  snapshot = null;
  return declarations;
}

const key = (owner: string, id: string) => `${owner}/${id}`;

/** One pass over the Stack's own folders and every declared one, sharing one inode set so nested folders count once. Runs in the background. */
async function pass(): Promise<Snapshot> {
  const seen = new Set<string>();
  const models = await folderBytes(modelsDir, seen), engines = await folderBytes(engineRoot, seen), stackData = await folderBytes(dataDir, seen);
  const folders = new Map<string, Measure>();
  for (const d of listDeclarations()) for (const f of d.folders) {
    if (!existsSync(f.path)) { folders.set(key(d.owner, f.id), { bytes: null, state: "not_readable" }); continue; }
    const denied = { count: 0 };
    const bytes = await folderBytes(f.path, seen, denied);
    // The top folder itself cannot be listed: the size is unknown, never zero. A readable top with some denied subfolders is a lower bound.
    folders.set(key(d.owner, f.id), denied.count === 0 ? { bytes, state: "measured" } : bytes === 0 ? { bytes: null, state: "not_readable" } : { bytes, state: "partial" });
  }
  return { at: Date.now(), stack: { models, engines, stackData }, folders };
}
export function measureDeclaredNow(): Promise<Snapshot> {
  inflight ??= pass().then((s) => { snapshot = s; return s; }).finally(() => { inflight = null; });
  return inflight;
}
/** The cached numbers, instantly; starts a background measure when there is none or it is old. */
export function cachedSnapshot(): Snapshot | null {
  if (!snapshot || Date.now() - snapshot.at > TTL_MS) void measureDeclaredNow().catch(() => undefined);
  return snapshot;
}
export function measureOf(snap: Snapshot | null, owner: string, id: string): Measure { return snap?.folders.get(key(owner, id)) ?? { bytes: null, state: "measuring" }; }

/** The drive a folder sits on, by device number; a folder whose drive is unknown counts on the main drive. */
export function deviceOf(path: string): number | null { try { return statSync(path).dev; } catch { return null; } }

export function __resetDeclaredFoldersForTests(): void { declarations = null; snapshot = null; inflight = null; rmSync(file(), { force: true }); }
