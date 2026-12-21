import { expect, test } from "bun:test";
import { __setProcessTreeReadersForTests, isAlive, processTree, signalAll, startTimeOf, TreeSnapshot } from "@/lib/processTree";

test("startTimeOf returns an empty value for a gone pid and reads the live pid", () => {
  __setProcessTreeReadersForTests({ processTable: () => [], commandLine: () => "command", startTime: (pid) => pid === process.pid ? "live-start" : "" });
  expect(startTimeOf(process.pid)).not.toBe("");
  expect(startTimeOf(2_000_000_000)).toBe("");
  __setProcessTreeReadersForTests(null);
});

test("invalid pids never produce trees, liveness or signals, even with permissive readers", async () => {
  const signals: number[] = [];
  const realKill = process.kill;
  process.kill = ((pid: number, signal?: number | NodeJS.Signals) => { if (signal !== 0) signals.push(pid); return true; }) as typeof process.kill;
  __setProcessTreeReadersForTests({ processTable: () => [{ pid: 99, ppid: -1 }], commandLine: () => "every-pid" });
  try {
    for (const pid of [-1, 0, 1, 1.5, NaN]) {
      expect(processTree(pid)).toEqual([]);
      expect(isAlive(pid)).toBe(false);
      signalAll([pid], "SIGTERM");
      const tree = new TreeSnapshot(pid);
      expect(tree.refresh()).toEqual([]);
      expect(tree.alive()).toEqual([]);
      await tree.stopAll(0);
    }
    expect(signals).toEqual([]);
  } finally { process.kill = realKill; __setProcessTreeReadersForTests(null); }
});

test("fake child without a pid and permissive process readers signals nothing", async () => {
  const signals: number[] = [];
  const realKill = process.kill;
  process.kill = ((pid: number, signal?: number | NodeJS.Signals) => { if (signal !== 0) signals.push(pid); return true; }) as typeof process.kill;
  __setProcessTreeReadersForTests({ processTable: () => [{ pid: 41, ppid: -1 }], commandLine: () => "all pids look live" });
  try {
    const child = {} as { pid?: number };
    const tree = new TreeSnapshot(child.pid ?? -1);
    await tree.stopAll(0);
    expect(signals).toEqual([]);
  } finally { process.kill = realKill; __setProcessTreeReadersForTests(null); }
});
