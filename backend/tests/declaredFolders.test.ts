import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { __resetDeclaredFoldersForTests, measureDeclaredNow } from "@/lib/declaredFolders";
import { __resetStorageUsageForTests } from "@/lib/storageUsage";

let dir = "";
afterEach(() => { __resetDeclaredFoldersForTests(); __resetStorageUsageForTests(); if (dir) { try { chmodSync(join(dir, "backups"), 0o700); } catch { /* absent */ } rmSync(dir, { recursive: true, force: true }); } dir = ""; });

const put = (body: unknown) => app.request("/stack/v1/storage/declared-folders", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
type Usage = { drives: Array<{ id: string; parts: Array<{ kind: string; label: string; bytes: number | null; status?: string }> }> };
const mainParts = async (q: string) => ((await (await app.request(`/stack/v1/storage/usage?${q}`)).json()) as Usage).drives[0]!.parts;

test("a program declares its folders; quick answers instantly with 'measuring', then real sizes once measured", async () => {
  dir = mkdtempSync(join(tmpdir(), "decl-"));
  mkdirSync(join(dir, "data")); mkdirSync(join(dir, "backups"));
  writeFileSync(join(dir, "data", "a.bin"), Buffer.alloc(500_000)); writeFileSync(join(dir, "backups", "b.bin"), Buffer.alloc(200_000));
  const res = await put({ owner: "home", label: "MaiPai Home", folders: [{ id: "data", label: "Home data", path: join(dir, "data"), kind: "data" }, { id: "backups", label: "Home backups", path: join(dir, "backups"), kind: "backups" }] });
  expect(res.status).toBe(200);
  const first = await mainParts("quick=1");
  expect(first.find((p) => p.kind === "app_data")!.status).toBe("measuring");
  expect(first.find((p) => p.kind === "app_data")!.bytes).toBeNull();
  await measureDeclaredNow();
  const parts = await mainParts("quick=1");
  const data = parts.find((p) => p.kind === "app_data")!, backups = parts.find((p) => p.kind === "app_backups")!;
  expect(data.label).toBe("MaiPai Home data"); expect(backups.label).toBe("MaiPai Home backups");
  expect(data.bytes!).toBeGreaterThanOrEqual(500_000); expect(data.bytes!).toBeLessThan(900_000);
  expect(backups.bytes!).toBeGreaterThanOrEqual(200_000); expect(backups.bytes!).toBeLessThan(600_000);
  expect(parts.find((p) => p.kind === "other")).toBeDefined();
});

test("an unreadable folder is 'not_readable' with no size, never zero", async () => {
  if (process.getuid?.() === 0) return;
  dir = mkdtempSync(join(tmpdir(), "decl-"));
  mkdirSync(join(dir, "backups")); writeFileSync(join(dir, "backups", "b.bin"), Buffer.alloc(100_000)); chmodSync(join(dir, "backups"), 0o000);
  await put({ owner: "home", label: "MaiPai Home", folders: [{ id: "backups", label: "Home backups", path: join(dir, "backups"), kind: "backups" }] });
  await measureDeclaredNow();
  const b = (await mainParts("quick=1")).find((p) => p.kind === "app_backups")!;
  expect(b.status).toBe("not_readable"); expect(b.bytes).toBeNull();
});

test("a second declaration by the same owner replaces the first; an empty list removes it", async () => {
  dir = mkdtempSync(join(tmpdir(), "decl-")); mkdirSync(join(dir, "d"));
  await put({ owner: "home", label: "MaiPai Home", folders: [{ id: "data", label: "Home data", path: join(dir, "d"), kind: "data" }] });
  expect((await mainParts("quick=1")).some((p) => p.kind === "app_data")).toBe(true);
  await put({ owner: "home", label: "MaiPai Home", folders: [] });
  expect((await mainParts("quick=1")).some((p) => p.kind === "app_data")).toBe(false);
});

test("a relative path is refused with a reason", async () => {
  const res = await put({ owner: "home", label: "MaiPai Home", folders: [{ id: "x", label: "X", path: "relative/dir", kind: "data" }] });
  expect(res.status).toBe(422);
});
