import { afterAll, beforeEach, expect, test } from "bun:test";
import { __configureVolumeGuardForTests, setRegisteredVolumeRoots, probeVolume } from "@/lib/volumeGuard";
import { __resetRemountForTests, findUnmounted, remountMissingDrives, type RemountDeps } from "@/lib/driveRemount";

// One test process runs every file: leave the guard as other files expect it (reads allowed before the first probe, no registered drives).
afterAll(() => __configureVolumeGuardForTests({ reset: true, probe: null, timeoutMs: 3_000, assumeReadyUntilProbed: true }));

const ROOT = "/Volumes/2TB-E";
let mounts: string[];
beforeEach(async () => {
  __resetRemountForTests(); mounts = [];
  __configureVolumeGuardForTests({ reset: true, assumeReadyUntilProbed: false, probe: async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); } });
  setRegisteredVolumeRoots([ROOT]);
  await probeVolume(ROOT);
});
const deps = (volumes: { id: string; name: string }[], ok = true): RemountDeps => ({ unmounted: async () => volumes, mount: async (id) => { mounts.push(id); return ok; }, now: () => 1_000_000 });

test("finds attached volumes that have a name and no mount point", () => {
  const tree = { AllDisksAndPartitions: [{ DeviceIdentifier: "disk7", APFSVolumes: [{ DeviceIdentifier: "disk7s1", VolumeName: "2TB-E" }, { DeviceIdentifier: "disk7s2", VolumeName: "Data", MountPoint: "/Volumes/Data" }] }] };
  expect(findUnmounted(tree)).toEqual([{ id: "disk7s1", name: "2TB-E" }]);
});

test("mounts the one unmounted volume carrying the missing drive's name", async () => {
  __configureVolumeGuardForTests({ probe: async () => undefined });
  expect(await remountMissingDrives(deps([{ id: "disk7s1", name: "2TB-E" }, { id: "disk9s1", name: "Other" }]), "darwin")).toEqual([ROOT]);
  expect(mounts).toEqual(["disk7s1"]);
});

test("does nothing when two volumes share the name, when none match, off macOS, or within a minute of a try", async () => {
  expect(await remountMissingDrives(deps([{ id: "a", name: "2TB-E" }, { id: "b", name: "2TB-E" }]), "darwin")).toEqual([]);
  __resetRemountForTests();
  expect(await remountMissingDrives(deps([{ id: "c", name: "Other" }]), "darwin")).toEqual([]);
  __resetRemountForTests();
  expect(await remountMissingDrives(deps([{ id: "d", name: "2TB-E" }]), "linux")).toEqual([]);
  expect(await remountMissingDrives(deps([{ id: "e", name: "2TB-E" }], false), "darwin")).toEqual([]);
  expect(await remountMissingDrives(deps([{ id: "f", name: "2TB-E" }]), "darwin")).toEqual([]);
  expect(mounts).toEqual(["e"]);
});

test("syncDriveHealth is exported and the Repair code prefix is stable", async () => {
  const mod = await import("@/lib/driveRemount");
  expect(mod.DRIVE_HEALTH_PREFIX).toBe("drive.missing.");
  expect(typeof mod.syncDriveHealth).toBe("function");
  expect(typeof mod.repairDrive).toBe("function");
});

test("hung diskutil is killed", async () => {
  const { sh } = await import("@/lib/driveRemount");
  let killed = false, close: () => void = () => {};
  const stdout = new ReadableStream({ start(c) { close = () => c.close(); } });
  const exited = new Promise<void>((resolve) => { const t = setInterval(() => { if (killed) { clearInterval(t); close(); resolve(); } }, 2); });
  const out = await sh(["diskutil", "list"], undefined, { timeoutMs: 20, spawn: () => ({ stdout, exited, kill: () => { killed = true; } }) });
  expect(killed).toBe(true);
  expect(out).toBe("");
});
