import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __setDiskReaderForTests } from "@/lib/diskState";
import { __resetStorageUsageForTests, folderBytes, storageUsage } from "@/lib/storageUsage";
import { addDisk, removeDisk } from "@/lib/disks";
import { app } from "@/app";

let dir = "";
afterEach(() => { __setDiskReaderForTests(null); __resetStorageUsageForTests(); if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

test("folderBytes counts a hard-linked file once", async () => {
  dir = mkdtempSync(join(tmpdir(), "usage-"));
  writeFileSync(join(dir, "a.bin"), Buffer.alloc(200_000)); linkSync(join(dir, "a.bin"), join(dir, "b.bin"));
  const once = await folderBytes(dir);
  expect(once).toBeGreaterThanOrEqual(200_000); expect(once).toBeLessThan(400_000);
});

test("an added drive reports its models folder apart from everything else on it", async () => {
  dir = mkdtempSync(join(tmpdir(), "usage-"));
  const disk = addDisk({ label: "Usage Test Drive", rootPath: dir, removable: true });
  try {
    writeFileSync(join(dir, "maipai-models", "m.gguf"), Buffer.alloc(300_000));
    writeFileSync(join(dir, "photos.bin"), Buffer.alloc(900_000));
    const res = await app.request("/stack/v1/storage/usage?refresh=1");
    expect(res.status).toBe(200);
    const body = await res.json() as Awaited<ReturnType<typeof storageUsage>>;
    const drive = body.drives.find((d) => d.id === disk.id)!;
    expect(body.drives[0]!.id).toBe("main");
    const models = drive.parts.find((p) => p.kind === "models")!, other = drive.parts.find((p) => p.kind === "other")!;
    expect(models.bytes!).toBeGreaterThanOrEqual(300_000);
    expect(drive.model_bytes).toBe(models.bytes!);
    expect(other.bytes).toBe(Math.max(0, drive.used_bytes - models.bytes! - (drive.parts.find((p) => p.kind === "styles")?.bytes ?? 0)));
    expect(body.totals.model_bytes).toBeGreaterThanOrEqual(models.bytes!);
  } finally { removeDisk(disk.id); }
});

test("quick mode answers without walking: models from recorded sizes, the rest as everything else", async () => {
  dir = mkdtempSync(join(tmpdir(), "usage-"));
  const disk = addDisk({ label: "Quick Test Drive", rootPath: dir, removable: true });
  try {
    const res = await app.request("/stack/v1/storage/usage?quick=1");
    const body = await res.json() as Awaited<ReturnType<typeof storageUsage>>;
    const drive = body.drives.find((d) => d.id === disk.id)!;
    expect(drive.parts.map((p) => p.kind)).toEqual(["models", "other"]);
    expect(drive.parts[0]!.bytes! + drive.parts[1]!.bytes!).toBe(drive.used_bytes);
  } finally { removeDisk(disk.id); }
});
