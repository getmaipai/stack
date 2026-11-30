// STORAGE-USAGE-01: what is using each drive, split into the models (and styles) the Stack downloaded, the engines,
// the Stack's own data, and everything else on the drive. Sizes are allocated bytes found by walking each folder once
// (hard links and symlinks counted once), cached for five minutes. A drive that is not connected is listed without sizes.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { dataDir, modelsDir } from "@/lib/paths";
import { engineRoot } from "@/lib/store/layout";
import { listDisks, MAIN_DISK_ID } from "@/lib/disks";
import { listModels } from "@/lib/modelStore";
import { volumeReadyFor } from "@/lib/volumeGuard";
import { featureOf } from "@/lib/featureMoves";
import { CATEGORY_DEFS } from "@/lib/choiceCategories";
import { cachedSnapshot, deviceOf, listDeclarations, measureDeclaredNow, measureOf, type MeasureState, type Snapshot } from "@/lib/declaredFolders";

export type UsageKind = "models" | "styles" | "engines" | "stack_data" | "app_data" | "app_backups" | "other";
/** `bytes` is null (never zero) when the size is unknown: `status` says why (measuring, or not_readable), and "partial" means a lower bound. */
export interface UsagePart { kind: UsageKind; label: string; bytes: number | null; status?: MeasureState; items?: Array<{ id: string; label: string; bytes: number }> }
export interface DriveUsage { id: string; label: string; root_path: string; connected: boolean; total_bytes: number; free_bytes: number; used_bytes: number; model_bytes: number; parts: UsagePart[] }
export interface StorageUsage { sampled_at: string; drives: DriveUsage[]; totals: { total_bytes: number; free_bytes: number; used_bytes: number; model_bytes: number; other_bytes: number } }

/** Allocated bytes under a folder: each inode once, symlinks not followed. A folder that cannot be read counts as zero. */
export async function folderBytes(root: string, seen: Set<string> = new Set(), denied?: { count: number }): Promise<number> {
  if (!volumeReadyFor(root)) return 0;
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) { if (denied && (error as NodeJS.ErrnoException).code !== "ENOENT") denied.count += 1; return; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      try {
        const info = await lstat(path, { bigint: false });
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) { await walk(path); continue; }
        const key = `${info.dev}:${info.ino}`;
        if (seen.has(key)) continue;
        seen.add(key); total += (info.blocks ?? 0) * 512 || info.size;
      } catch { /* vanished while walking */ }
    }
  };
  await walk(root);
  return total;
}

const featureLabel = (id: string | null): { id: string; label: string } => { if (!id) return { id: "other", label: "Other models" }; return { id, label: CATEGORY_DEFS.find((def) => def.id === id)?.label ?? id }; };
function modelItems(diskId: string): Array<{ id: string; label: string; bytes: number }> {
  const byFeature = new Map<string, { id: string; label: string; bytes: number }>();
  for (const model of listModels()) {
    if ((model.diskId ?? MAIN_DISK_ID) !== diskId || !model.sizeBytes) continue;
    const f = featureLabel(featureOf(model.id)); const row = byFeature.get(f.id) ?? { ...f, bytes: 0 };
    row.bytes += model.sizeBytes; byFeature.set(f.id, row);
  }
  return [...byFeature.values()].sort((a, b) => b.bytes - a.bytes);
}

/** The slices that programs declared (MaiPai Home's data and backups) which sit on this drive, one part per owner and kind. */
function declaredParts(snap: Snapshot | null, driveDev: number | null, isMain: boolean): UsagePart[] {
  const parts: UsagePart[] = [];
  for (const owner of listDeclarations()) for (const kind of ["data", "backups"] as const) {
    const rows = owner.folders.filter((f) => f.kind === kind && (deviceOf(f.path) ?? (isMain ? driveDev : null)) === driveDev).map((f) => ({ f, m: measureOf(snap, owner.owner, f.id) }));
    if (!rows.length) continue;
    const known = rows.filter((r) => r.m.bytes !== null), bytes = known.length ? known.reduce((n, r) => n + (r.m.bytes ?? 0), 0) : null;
    const states = rows.map((r) => r.m.state);
    const status: MeasureState = states.includes("measuring") ? "measuring" : states.every((x) => x === "not_readable") ? "not_readable" : states.every((x) => x === "measured") ? "measured" : "partial";
    parts.push({ kind: kind === "data" ? "app_data" : "app_backups", label: rows.length === 1 ? rows[0]!.f.label : `${owner.label} ${kind}`, bytes, status, items: rows.map((r) => ({ id: r.f.id, label: r.f.label, bytes: r.m.bytes ?? 0 })) });
  }
  return parts;
}

/** `quick` skips every folder walk: models are the sizes the Stack recorded, and everything else is the rest of the used space, so the answer is instant even on a multi-terabyte drive. */
export async function computeStorageUsage(quick = false): Promise<StorageUsage> {
  const drives: DriveUsage[] = [];
  for (const disk of await listDisks()) {
    const base = { id: disk.id, label: disk.label, root_path: disk.root_path, connected: disk.connected, total_bytes: disk.total_bytes, free_bytes: disk.free_bytes };
    if (!disk.connected) { drives.push({ ...base, used_bytes: 0, model_bytes: 0, parts: [] }); continue; }
    const used = Math.max(0, disk.total_bytes - disk.free_bytes);
    const isMain = disk.id === MAIN_DISK_ID;
    const driveDev = deviceOf(disk.root_path);
    const snap = quick ? cachedSnapshot() : await measureDeclaredNow();
    const parts: UsagePart[] = []; let models = 0, styles = 0, stackKnown = 0;
    if (isMain && snap) { models = snap.stack.models; stackKnown = models + snap.stack.engines + snap.stack.stackData; }
    else if (!isMain && !quick) {
      const seen = new Set<string>(); models = await folderBytes(join(disk.root_path, "maipai-models"), seen); styles = await folderBytes(join(disk.root_path, "loras"), seen); stackKnown = models + styles;
    } else { models = modelItems(disk.id).reduce((n, i) => n + i.bytes, 0); stackKnown = models; }
    parts.push({ kind: "models", label: "Models", bytes: models, items: modelItems(disk.id) });
    if (!isMain && !quick) parts.push({ kind: "styles", label: "Styles", bytes: styles });
    if (isMain && snap) parts.push({ kind: "engines", label: "Engines", bytes: snap.stack.engines }, { kind: "stack_data", label: "Stack data", bytes: snap.stack.stackData });
    const declared = declaredParts(snap, driveDev, isMain);
    parts.push(...declared);
    const declaredKnown = declared.reduce((n, p) => n + (p.bytes ?? 0), 0);
    parts.push({ kind: "other", label: "Everything else on this drive", bytes: Math.max(0, used - stackKnown - declaredKnown) });
    drives.push({ ...base, used_bytes: used, model_bytes: models + styles, parts });
  }
  // One physical volume can back two entries (a folder added on the system disk); count each volume once in the totals.
  const seenVolumes = new Set<string>(); let total = 0, free = 0, used = 0, model = 0;
  for (const d of drives) { if (!d.connected) continue; const key = `${d.total_bytes}:${d.free_bytes}`; model += d.model_bytes; if (seenVolumes.has(key)) continue; seenVolumes.add(key); total += d.total_bytes; free += d.free_bytes; used += d.used_bytes; }
  return { sampled_at: new Date().toISOString(), drives, totals: { total_bytes: total, free_bytes: free, used_bytes: used, model_bytes: model, other_bytes: Math.max(0, used - model) } };
}

let cache: { at: number; value: StorageUsage } | null = null;
let inflight: Promise<StorageUsage> | null = null;
const TTL_MS = 5 * 60_000;
export async function storageUsage(refresh = false, quick = false): Promise<StorageUsage> {
  if (quick) return computeStorageUsage(true);
  if (!refresh && cache && Date.now() - cache.at < TTL_MS) return cache.value;
  inflight ??= computeStorageUsage().then((value) => { cache = { at: Date.now(), value }; return value; }).finally(() => { inflight = null; });
  return inflight;
}
export function __resetStorageUsageForTests(): void { cache = null; inflight = null; }
