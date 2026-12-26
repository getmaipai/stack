// DATA-LOCATION-STACK: the Stack's own record, never-create, the missing-class
// health item and the move of a class with its links kept. Every path is a
// temp folder of the test's own; nothing reads the live Stack's record.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDataLocation, readFolderMarker, writeDataLocation } from "@maipai/core/src/dataLocation";
import * as guardedFs from "@/lib/fs";
import { blockedClassFolders, setBlockedClassFolders } from "@/lib/classGuard";
import { adoptStackRecord, bootStackClasses, checkStackClasses, locateStackClass, mayRecordAccount, resolveStackLocations, StackStartRefusedError, type StackLocations } from "@/lib/dataRecord";
import { missingClassCode, syncClassHealth } from "@/lib/dataHealth";
import { describeLocations, preflightStackMove, recoverStackMove, runStackMove, stagingPath } from "@/lib/dataMove";

const PLENTY = () => 10 ** 15;
let tmp: string;
let root: string;
let recordPath: string;

function locations(): StackLocations { return resolveStackLocations({ defaultRoot: root, recordPath }); }
function adopted(): StackLocations { const loc = locations(); expect(adoptStackRecord(loc)).not.toBeNull(); return locations(); }

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "stack-dl-")));
  root = join(tmp, "stack", "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "stack.db"), "db");
  recordPath = join(tmp, "account", ".maipai", "stack", "data-location.json");
});
afterEach(() => { setBlockedClassFolders([]); rmSync(tmp, { recursive: true, force: true }); });

describe("the Stack's own record", () => {
  test("adoption marks every class folder and writes the record beside the lock, once", () => {
    const record = adoptStackRecord(locations())!;
    expect(record.writtenBy).toBe("adopt");
    expect(record.productRoot).toBe(root);
    const onDisk = readDataLocation(recordPath)!;
    expect(onDisk.householdFolderId).toBe(record.householdFolderId);
    for (const [id, sub] of [["stack-state", ""], ["stack-models", "models"], ["stack-engines", "engines"], ["stack-logs", "logs"]] as const) {
      const marker = readFolderMarker(join(root, sub))!;
      expect(marker).toMatchObject({ product: "stack", class: id, householdFolderId: record.householdFolderId, generation: 1 });
    }
    // A second start finds the record and adopts nothing.
    expect(adoptStackRecord(locations())).toBeNull();
    expect(checkStackClasses(locations()).every((s) => s.ok && s.source === "record")).toBe(true);
  });

  test("a record another install owns is not read as this one's, and adoption leaves it alone", () => {
    const loc = adopted();
    const other = { ...loc.record!, productRoot: join(tmp, "elsewhere") };
    writeDataLocation(recordPath, other);
    const seen = locations();
    expect(seen.record).toBeNull();
    expect(seen.foreignRoot).toBe(join(tmp, "elsewhere"));
    expect(adoptStackRecord(seen)).toBeNull();
    expect(locateStackClass(seen, "stack-models").source).toBe("default");
  });

  test("a folder that already carries a marker is never claimed by a new adoption", () => {
    adopted();
    rmSync(recordPath);
    expect(adoptStackRecord(locations())).toBeNull();
    expect(existsSync(recordPath)).toBe(false);
  });

  test("an unreadable record refuses to start and names the record", () => {
    mkdirSync(join(tmp, "account", ".maipai", "stack"), { recursive: true });
    writeFileSync(recordPath, "{ not json");
    expect(() => bootStackClasses(locations())).toThrow(StackStartRefusedError);
  });
});

describe("a missing class folder", () => {
  test("a missing stack-state refuses to start and creates nothing", () => {
    adopted();
    renameSync(root, join(tmp, "unplugged"));
    expect(() => bootStackClasses(locations())).toThrow(/Refusing to start: the folder for stack state/);
    expect(existsSync(root)).toBe(false);
  });

  test("a stack-state folder with another install's marker refuses to start too", () => {
    adopted();
    const marker = JSON.parse(readFileSync(join(root, "maipai-folder.json"), "utf8"));
    writeFileSync(join(root, "maipai-folder.json"), JSON.stringify({ ...marker, householdFolderId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }));
    expect(() => bootStackClasses(locations())).toThrow(StackStartRefusedError);
  });

  test("a missing models drive is blocked: nothing under it is ever created, and the rest boots", async () => {
    const loc = adopted();
    const drive = join(tmp, "Big");
    mkdirSync(drive);
    await runStackMove(loc, { classId: "stack-models", to: join(drive, "models") }, { freeBytes: PLENTY });
    renameSync(drive, join(tmp, "Big-unplugged"));

    const statuses = bootStackClasses(locations());
    const models = statuses.find((s) => s.id === "stack-models")!;
    expect(models).toMatchObject({ ok: false, reason: "missing-folder", path: join(drive, "models") });
    expect(statuses.filter((s) => s.id !== "stack-models").every((s) => s.ok)).toBe(true);
    expect(blockedClassFolders().map((b) => b.classId)).toEqual(["stack-models"]);

    // Every create through the Stack's fs module fails like an unplugged drive.
    expect(() => guardedFs.mkdirSync(join(drive, "models", "hub"), { recursive: true })).toThrow(/ENOENT/);
    expect(() => guardedFs.writeFileSync(join(drive, "models", "x.json"), "{}")).toThrow(/ENOENT/);
    expect(guardedFs.existsSync(join(drive, "models"))).toBe(false);
    expect(existsSync(drive)).toBe(false);
    // Other classes stay writable.
    guardedFs.mkdirSync(join(root, "engines", "llama"), { recursive: true });
    expect(existsSync(join(root, "engines", "llama"))).toBe(true);
  });

  test("a missing class raises one health item, and it resolves when the drive is back", async () => {
    const loc = adopted();
    const drive = join(tmp, "Big");
    mkdirSync(drive);
    await runStackMove(loc, { classId: "stack-models", to: join(drive, "models") }, { freeBytes: PLENTY });
    renameSync(drive, join(tmp, "Big-away"));

    const raised: Array<{ code: string; severity: string; text: string }> = [];
    const resolved: string[] = [];
    const deps = { raise: (item: { code: string; severity: string; text: string }) => raised.push(item), resolve: (code: string) => resolved.push(code) };
    syncClassHealth(checkStackClasses(locations()), deps);
    expect(raised.map((r) => r.code)).toEqual([missingClassCode("stack-models")]);
    expect(raised[0]!.severity).toBe("error");
    expect(raised[0]!.text).toContain(join(drive, "models"));
    expect(blockedClassFolders().map((b) => b.classId)).toEqual(["stack-models"]);

    renameSync(join(tmp, "Big-away"), drive);
    raised.length = 0; resolved.length = 0;
    syncClassHealth(checkStackClasses(locations()), deps);
    expect(raised).toEqual([]);
    expect(resolved).toContain(missingClassCode("stack-models"));
    expect(blockedClassFolders()).toEqual([]);
  });

  test("without a record nothing is blocked: today's layout keeps working", () => {
    const statuses = bootStackClasses(locations());
    expect(statuses.every((s) => s.ok && s.source === "default")).toBe(true);
    expect(blockedClassFolders()).toEqual([]);
  });
});

describe("moving a class", () => {
  function seedModels(): void {
    const models = join(root, "models");
    mkdirSync(join(models, "hub", "blobs"), { recursive: true });
    mkdirSync(join(models, "hub", "snapshots", "main"), { recursive: true });
    writeFileSync(join(models, "hub", "blobs", "abc"), "weights".repeat(1000));
    linkSync(join(models, "hub", "blobs", "abc"), join(models, "hub", "blobs", "abc-hard"));
    symlinkSync("../../blobs/abc", join(models, "hub", "snapshots", "main", "model.gguf"));
  }

  test("a stack-models move keeps every hard link and symlink and switches the record", async () => {
    seedModels();
    const loc = adopted();
    const target = join(tmp, "Big", "MaiPai", "models");
    mkdirSync(join(tmp, "Big", "MaiPai"), { recursive: true });
    const result = await runStackMove(loc, { classId: "stack-models", to: target }, { freeBytes: PLENTY });
    expect(result.stages).toEqual(["planned", "copying", "verified", "switched"]);
    expect(result.restartNeeded).toBe(true);

    const a = statSync(join(target, "hub", "blobs", "abc")), b = statSync(join(target, "hub", "blobs", "abc-hard"));
    expect(a.ino).toBe(b.ino);
    expect(a.nlink).toBe(2);
    const link = join(target, "hub", "snapshots", "main", "model.gguf");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe("../../blobs/abc");
    expect(readFileSync(link, "utf8")).toBe("weights".repeat(1000));

    const record = readDataLocation(recordPath)!;
    expect(record.classes["stack-models"]).toMatchObject({ path: target, generation: 2 });
    expect(record.move!.steps[0]).toMatchObject({ class: "stack-models", state: "switched", staging: null });
    expect(readFolderMarker(target)).toMatchObject({ class: "stack-models", generation: 2, moveId: result.moveId });
    // The old copy stays whole for the running Stack, its marker retired.
    expect(readFolderMarker(join(root, "models"))!.retired).toMatchObject({ movedTo: target, moveId: result.moveId });
    expect(existsSync(join(root, "models", "hub", "blobs", "abc"))).toBe(true);
    // The next start resolves the class to its new folder and every class is usable.
    const next = locations();
    expect(locateStackClass(next, "stack-models")).toEqual({ path: target, source: "record" });
    expect(checkStackClasses(next).every((s) => s.ok)).toBe(true);
    expect(recoverStackMove(next).actions).toContain(`stack-models now lives at ${target}`);
    expect(readDataLocation(recordPath)!.move!.steps[0]!.state).toBe("healthy");
  });

  test("a copy that fails leaves no staging folder or move record, and the move can be tried again", async () => {
    seedModels();
    const loc = adopted();
    const target = join(tmp, "Big", "MaiPai", "models");
    mkdirSync(join(tmp, "Big", "MaiPai"), { recursive: true });
    const blob = join(root, "models", "hub", "blobs", "abc");
    chmodSync(blob, 0o000);
    try {
      await expect(runStackMove(loc, { classId: "stack-models", to: target }, { freeBytes: PLENTY })).rejects.toThrow();
    } finally { chmodSync(blob, 0o600); }
    expect(readDataLocation(recordPath)!.move).toBeNull();
    expect(guardedFs.readdirSync(join(tmp, "Big", "MaiPai"))).toEqual([]);
    expect(preflightStackMove(loc, { classId: "stack-models", to: target }, { freeBytes: PLENTY }).ok).toBe(true);
  });

  test("stack-logs starts empty in its new folder", async () => {
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(join(root, "logs", "stack.log"), "old lines");
    const loc = adopted();
    const target = join(tmp, "logs-elsewhere");
    await runStackMove(loc, { classId: "stack-logs", to: target }, { freeBytes: PLENTY });
    expect(guardedFs.readdirSync(target)).toEqual(["maipai-folder.json"]);
    expect(readFileSync(join(root, "logs", "stack.log"), "utf8")).toBe("old lines");
  });

  test("preflight refuses before touching anything", () => {
    expect(preflightStackMove(locations(), { classId: "stack-models", to: join(tmp, "x") }).problems[0]).toMatch(/no location record/);
    const loc = adopted();
    const refuse = (classId: string, to: string) => preflightStackMove(loc, { classId, to }, { freeBytes: PLENTY });
    expect(refuse("stack-state", join(tmp, "state")).problems[0]).toMatch(/only while the Stack is stopped/);
    expect(refuse("nope", join(tmp, "x")).ok).toBe(false);
    expect(refuse("stack-models", "relative/path").ok).toBe(false);
    expect(refuse("stack-models", join(tmp, "missing-drive", "models")).problems.join(" ")).toMatch(/does not exist/);
    expect(existsSync(join(tmp, "missing-drive"))).toBe(false);
    mkdirSync(join(tmp, "full")); writeFileSync(join(tmp, "full", "f"), "x");
    expect(refuse("stack-models", join(tmp, "full")).problems.join(" ")).toMatch(/already something/);
    expect(refuse("stack-models", join(root, "engines", "models")).problems.join(" ")).toMatch(/overlaps/);
    expect(preflightStackMove(loc, { classId: "stack-models", to: join(tmp, "small") }, { freeBytes: () => 0 }).problems.join(" ")).toMatch(/not enough free space/);
    expect(refuse("stack-models", join(tmp, "fine")).ok).toBe(true);
    expect(readDataLocation(recordPath)!.move).toBeNull();
  });

  test("a move cut off before its switch is abandoned at the next start; the original stays", async () => {
    seedModels();
    const loc = adopted();
    const target = join(tmp, "cut", "models");
    mkdirSync(join(tmp, "cut"));
    let moveId = "";
    await expect(runStackMove(loc, { classId: "stack-models", to: target }, { freeBytes: PLENTY, fault: (point) => { if (point === "copied") { moveId = readDataLocation(recordPath)!.move!.id; throw new Error("killed"); } } })).rejects.toThrow("killed");
    expect(existsSync(stagingPath(moveId, "stack-models", target))).toBe(true);
    const next = locations();
    recoverStackMove(next);
    expect(existsSync(stagingPath(moveId, "stack-models", target))).toBe(false);
    const record = readDataLocation(recordPath)!;
    expect(record.move).toBeNull();
    expect(record.classes["stack-models"]).toBeUndefined();
    expect(checkStackClasses(locations()).every((s) => s.ok)).toBe(true);
    expect(existsSync(join(root, "models", "hub", "blobs", "abc-hard"))).toBe(true);
  });

  test("the locations view lists every class with its folder and state", () => {
    const view = describeLocations(adopted());
    expect(view.recorded).toBe(true);
    expect(view.classes.map((c) => c.id)).toEqual(["stack-state", "stack-models", "stack-engines", "stack-logs"]);
    expect(view.classes.every((c) => c.available)).toBe(true);
    expect(view.classes.find((c) => c.id === "stack-models")!.path).toBe(join(root, "models"));
  });
});

describe("adoption at the first start after an upgrade", () => {
  const service = { XPC_SERVICE_NAME: "com.maipai.stack" };
  // `recordPath` stands in for the account's own record; nothing outside `tmp` is touched.
  const account = (env: Record<string, string>) => ({ env, accountRecordPath: recordPath });

  test("a dev, proof or build-verify run never writes the account's record", () => {
    expect(adoptStackRecord(locations(), new Date(), account(service))).toBeNull(); // temp data folder, even under the service
    const inCheckout: StackLocations = { ...locations(), defaultRoot: "/opt/checkout/data" };
    expect(mayRecordAccount(inCheckout, account({}))).toBe(false);
    expect(mayRecordAccount(inCheckout, account({ XPC_SERVICE_NAME: "0" }))).toBe(false);
    expect(mayRecordAccount(inCheckout, account(service))).toBe(true);
    expect(mayRecordAccount({ ...inCheckout, defaultRoot: root }, account(service))).toBe(false);
    expect(existsSync(recordPath)).toBe(false);
    expect(existsSync(join(root, "maipai-folder.json"))).toBe(false);
  });

  test("a models link to a drive that is not there writes nothing, and records once the drive is back", () => {
    const drive = join(tmp, "Big");
    symlinkSync(join(drive, "models"), join(root, "models"));
    expect(adoptStackRecord(locations())).toBeNull();
    expect(existsSync(join(root, "maipai-folder.json"))).toBe(false);
    expect(existsSync(drive)).toBe(false);
    mkdirSync(join(drive, "models"), { recursive: true });
    expect(adoptStackRecord(locations())).not.toBeNull();
  });

  test("a folder that cannot be marked leaves no marker behind, so the next start can still record", () => {
    mkdirSync(join(root, "logs"), { mode: 0o500 });
    expect(() => adoptStackRecord(locations())).toThrow();
    expect(existsSync(join(root, "maipai-folder.json"))).toBe(false);
    chmodSync(join(root, "logs"), 0o700);
    expect(adoptStackRecord(locations())).not.toBeNull();
  });
});
