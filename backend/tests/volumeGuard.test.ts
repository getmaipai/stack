// VOLUME-STALL-01: a drive whose files do not answer (asleep, unplugged mid-call, or held by a macOS
// "access files on a removable volume" prompt) must never freeze the Stack. The probe that never
// returns is a real one: opening a named pipe for reading blocks in the kernel until a writer comes,
// the same way an open on a prompt-held volume blocks until someone clicks Allow.
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { app } from "@/app";
import * as guardedFs from "@/lib/fs";
import { __configureVolumeGuardForTests, primeVolumes, probeVolume, setRegisteredVolumeRoots, volumeReadyFor, volumeRootOf, volumeStatus, VolumeNotReadyError } from "@/lib/volumeGuard";
import { addDisk, diskStatus, listDisks, modelsRootFor, removeDisk, DriveNotConnectedError } from "@/lib/disks";

const scratch: string[] = [];
const made = (): string => { const dir = mkdtempSync(join(tmpdir(), "volume-guard-")); scratch.push(dir); return dir; };
const releases: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const release of releases.splice(0)) await release().catch(() => {});
  __configureVolumeGuardForTests({ reset: true, probe: null, timeoutMs: 3_000, assumeReadyUntilProbed: true });
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A probe whose open never returns until `release` writes to the pipe. */
function hangingProbe(): { probe: (root: string) => Promise<unknown>; release: () => Promise<void> } {
  const dir = made(), fifo = join(dir, "never");
  execFileSync("mkfifo", [fifo]);
  let opened: Array<Promise<unknown>> = [];
  const probe = (_root: string) => { const reading = open(fifo, "r").then((handle) => handle.close()); opened.push(reading); return reading; };
  // Opening the writer end would itself wait for a reader, so it is opened only while a probe is held, and only once.
  const release = async () => { if (!opened.length) return; const writer = await open(fifo, "w"); await writer.close(); await Promise.all(opened).catch(() => {}); opened = []; };
  releases.push(release);
  return { probe, release };
}

test("a path on /Volumes or on an added drive is its own volume; the system disk is not", () => {
  setRegisteredVolumeRoots(["/srv/drive-a", "/srv/drive-a/inner"]);
  expect(volumeRootOf("/srv/drive-a/inner/maipai-models/x.gguf")).toBe("/srv/drive-a/inner");
  expect(volumeRootOf("/srv/drive-a/maipai-models")).toBe("/srv/drive-a");
  expect(volumeRootOf("/usr/local/maipai-home/stack/data/models/x")).toBeNull();
  if (process.platform === "darwin") {
    expect(volumeRootOf("/Volumes/2TB-E/maipai-models/a")).toBe("/Volumes/2TB-E");
    expect(volumeRootOf("/Volumes/Macintosh HD/Users")).toBeNull();
  } else expect(volumeRootOf("/media/usb/maipai-models")).toBe("/media/usb");
});

test("a drive whose open never returns reads as not responding within the time limit, and the Stack keeps answering", async () => {
  const root = made(); writeFileSync(join(root, "model.gguf"), "weights");
  const { probe, release } = hangingProbe();
  __configureVolumeGuardForTests({ probe, timeoutMs: 150, assumeReadyUntilProbed: false });
  setRegisteredVolumeRoots([root]);
  const started = performance.now();
  const [status] = await primeVolumes(1_000);
  expect(performance.now() - started).toBeLessThan(900);
  expect(status!.state).toBe("not_responding");
  expect(status!.message).toContain("not responding");
  // Every synchronous call on that drive fails at once, as for an unplugged drive, instead of waiting.
  const path = join(root, "model.gguf");
  const callStarted = performance.now();
  expect(guardedFs.existsSync(path)).toBe(false);
  expect(guardedFs.statSync(path, { throwIfNoEntry: false })).toBeUndefined();
  let thrown: unknown;
  try { guardedFs.readFileSync(path); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(VolumeNotReadyError);
  expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
  expect(() => guardedFs.readdirSync(root)).toThrow(/not responding/);
  expect(performance.now() - callStarted).toBeLessThan(50);
  // /healthz answers in milliseconds while the probe is still held in the kernel.
  const asked = performance.now();
  const response = await app.request("/healthz");
  expect(response.status).toBe(200);
  expect(performance.now() - asked).toBeLessThan(500);
  // A second probe while the first is still out is not stacked on top of it.
  expect(await probeVolume(root)).toBe("not_responding");
  // The late answer (someone clicked Allow, the drive woke) makes the drive usable again with no restart.
  await release();
  await Bun.sleep(10);
  expect(volumeStatus(root).state).toBe("ready");
  expect(guardedFs.readFileSync(path, "utf8")).toBe("weights");
});

test("an unprobed drive is never read on the main thread: the first call starts a probe and fails fast", async () => {
  const root = made(); writeFileSync(join(root, "a"), "x");
  const { probe, release } = hangingProbe();
  __configureVolumeGuardForTests({ probe, timeoutMs: 100, assumeReadyUntilProbed: false });
  setRegisteredVolumeRoots([root]);
  expect(volumeReadyFor(join(root, "a"))).toBe(false);
  expect(volumeStatus(root).state).toBe("checking");
  await release(); await Bun.sleep(10);
  expect(volumeReadyFor(join(root, "a"))).toBe(true);
});

test("a refused permission and a missing drive each say what to do", async () => {
  const root = made();
  __configureVolumeGuardForTests({ probe: async () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); }, assumeReadyUntilProbed: false });
  expect(await probeVolume(root)).toBe("no_permission");
  expect(volumeStatus(root).message).toContain("System Settings");
  __configureVolumeGuardForTests({ probe: null });
  expect(await probeVolume(join(root, "gone"))).toBe("missing");
  expect(await probeVolume(root)).toBe("ready");
});

test("a drive that is not responding shows as such in the drive list and refuses installs as not connected", async () => {
  const root = made();
  const disk = addDisk({ label: "Sleepy", rootPath: root, removable: true });
  try {
    const { probe } = hangingProbe();
    __configureVolumeGuardForTests({ probe, timeoutMs: 100, assumeReadyUntilProbed: false });
    await probeVolume(resolve(root));
    const started = performance.now();
    const view = (await listDisks()).find((item) => item.id === disk.id)!;
    expect(view).toMatchObject({ connected: false, status: "not_responding" });
    expect(view.status_message).toContain("not responding");
    expect(diskStatus(disk.id)).toMatchObject({ connected: false, state: "not_responding" });
    expect(diskStatus(disk.id).message).toStartWith("Sleepy is not responding");
    expect(() => modelsRootFor(disk.id)).toThrow(DriveNotConnectedError);
    expect(performance.now() - started).toBeLessThan(200);
  } finally { __configureVolumeGuardForTests({ probe: null, assumeReadyUntilProbed: true }); removeDisk(disk.id); }
});

test("source files reach the file system through @/lib/fs, never node:fs directly", () => {
  const src = resolve(import.meta.dir, "..", "src"), offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!/\.tsx?$/.test(entry.name) || entry.name.endsWith(".test.ts") || path === join(src, "lib", "fs.ts")) continue;
      if (/(from\s+|require\(|import\()\s*["'](node:)?fs["']/.test(readFileSync(path, "utf8"))) offenders.push(path.slice(src.length + 1));
    }
  };
  walk(src);
  expect(offenders).toEqual([]);
});
