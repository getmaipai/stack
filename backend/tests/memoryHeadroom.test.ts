// Memory headroom (2026-12-23): a program outside the Stack (a runaway test run, 171 GB) ate the computer faster than the
// 5 s ladder reacted and macOS ran out of application memory. The Stack never stops that program, but it must see it coming,
// poll faster while memory is close to the reserve, give back everything it owns, and name the culprit.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { __resetHealthForTests, list as listHealth } from "@/lib/health";
import { __resetMemoryStateForTests, memoryLevel, recentActions, reserveBytes } from "@/lib/memoryState";
import { MemoryWatchdog, nextSampleDelayMs, rawLevel, type WatchdogActions } from "@/lib/memoryWatchdog";
import type { ProcessRow, SystemSample, SystemSampler } from "@/lib/memory/system";

const GB = 1_073_741_824;
const TOTAL = 128 * GB;

function sample(over: Partial<SystemSample> = {}, at = 1_000_000): SystemSample {
  return { at, totalBytes: TOTAL, availableBytes: 60 * GB, freeBytes: 40 * GB, wiredBytes: 30 * GB, compressorBytes: GB, swapUsedBytes: GB, swapTotalBytes: 8 * GB, pressureLevel: 1, pressure: "normal", degraded: false, ...over };
}
const reserve = reserveBytes(TOTAL);

beforeEach(() => { __resetMemoryStateForTests(); __resetHealthForTests(); });
afterEach(() => { __resetMemoryStateForTests(); __resetHealthForTests(); });

test("the reserve scales with the computer and the keep-free percent, small, and never over a quarter", () => {
  expect(reserveBytes(128 * GB, 8)).toBeCloseTo(10.24 * GB, -6);
  expect(reserveBytes(128 * GB, 4)).toBe(8 * GB);
  expect(reserveBytes(128 * GB, 12)).toBeCloseTo(15.36 * GB, -6);
  expect(reserveBytes(16 * GB, 8)).toBe(4 * GB);
  expect(reserveBytes(512 * GB, 8)).toBeCloseTo(40.96 * GB, -6);
  expect(reserveBytes(64 * GB, 30)).toBe(16 * GB);
});

test("a fast fall toward the floor is critical before the floor is reached, a slow one is not", () => {
  const at = (availableGb: number, dropGbPerSec: number) => rawLevel({ sample: sample({ availableBytes: availableGb * GB }), swapGrowthBytes: 0, reserve, dropBytesPerSec: dropGbPerSec * GB });
  expect(at(30, 4)).toBe("critical");
  expect(at(30, 0.1)).toBe("normal");
  expect(at(60, 1)).toBe("normal");
  expect(at(17, 1)).toBe("critical");
  expect(at(30, 0.2)).toBe("normal");
  expect(at(30, 0)).toBe("normal");
});

test("polling is every second near the reserve, while swap grows, at a warn level or while memory falls fast, and every 5 s otherwise", () => {
  const next = (over: Partial<SystemSample>, swapGrowthBytes = 0, dropBytesPerSec = 0, level: "normal" | "warn" | "critical" = "normal") => nextSampleDelayMs({ sample: sample(over), swapGrowthBytes, reserve, dropBytesPerSec, level });
  expect(next({})).toBe(5_000);
  expect(next({ availableBytes: reserve + 6 * GB })).toBe(1_000);
  expect(next({}, 300 * 1024 * 1024)).toBe(1_000);
  expect(next({}, 0, 0, "warn")).toBe(1_000);
  expect(next({}, 0, 0, "critical")).toBe(1_000);
  expect(next({}, 0, 0.5 * GB)).toBe(1_000);
  expect(next({ availableBytes: reserve + 40 * GB })).toBe(5_000);
});

function fakeSampler(rows: ProcessRow[]): SystemSampler & { next: SystemSample } {
  const state = { next: sample() };
  return { get next() { return state.next; }, set next(v) { state.next = v; }, sample: () => state.next, processes: () => rows, cwds: () => new Map(), hasClient: () => false } as never;
}
function fakeActions(): WatchdogActions & { log: string[]; notified: Array<Record<string, unknown>> } {
  const state = { log: [] as string[], notified: [] as Array<Record<string, unknown>> };
  return Object.assign(state, {
    unloadIdleWorkers: async () => { state.log.push("unload-idle"); return ["pictures"]; },
    cancelQueued: () => [] as string[], cancelRunning: () => [] as string[],
    evictRole: async () => { state.log.push("evict-judge"); return true; },
    reduceChat: async () => { state.log.push("reduce-chat"); return "reduced" as const; },
    restoreChat: async () => "restored" as const, restartChat: async () => {}, restartChatGuard: async () => {},
    notify: (data: Record<string, unknown>) => { state.notified.push(data); },
  });
}
const row = (over: Partial<ProcessRow> & { pid: number }): ProcessRow => ({ ppid: 1, rssBytes: GB, ageSeconds: 600, name: "proc", command: "proc", ...over });

test("a runaway program outside the Stack: the Stack gives back what it owns within seconds and names the culprit", async () => {
  const rows = [row({ pid: 500, name: "maipai-stack", command: "/usr/local/maipai-stack serve", rssBytes: 12 * GB }), row({ pid: 777, ppid: 3, name: "bun", command: "bun test", rssBytes: 90 * GB })];
  const sampler = fakeSampler(rows);
  const actions = fakeActions();
  let clock = 1_000_000;
  const dog = new MemoryWatchdog({ sampler, actions, now: () => clock, ownPid: 500, engineRoots: [], workerEntries: [], kill: () => { throw new Error("must never signal a process the Stack does not own"); }, commandOf: () => null });
  // 1 s ticks, memory falling 8 GB a second from 60 GB: the floor would be hit in about 7 s.
  for (let i = 0; i < 4; i++) {
    sampler.next = sample({ availableBytes: (60 - i * 8) * GB, at: clock }, clock);
    await dog.tick(); await Bun.sleep(0);
    clock += 1_000;
  }
  expect(memoryLevel()).toBe("critical");
  expect(actions.log).toContain("unload-idle");
  const notice = actions.notified.at(-1);
  expect(notice?.culprit).toEqual({ name: "bun", bytes: 90 * GB });
  const item = listHealth().find((entry) => entry.code === "memory-critical");
  expect(item?.cause).toContain("bun");
  expect(item?.cause).toContain("not part of MaiPai");
  expect(recentActions().some((action) => action.action === "outside-culprit" && action.detail.includes("bun"))).toBe(true);
});

test("no outside culprit is named when the Stack itself is the biggest user", async () => {
  const rows = [row({ pid: 500, name: "maipai-stack", command: "/usr/local/maipai-stack serve", rssBytes: 50 * GB }), row({ pid: 777, ppid: 3, name: "bun", rssBytes: 3 * GB })];
  const sampler = fakeSampler(rows);
  const actions = fakeActions();
  let clock = 2_000_000;
  const dog = new MemoryWatchdog({ sampler, actions, now: () => clock, ownPid: 500, engineRoots: [], workerEntries: [], kill: () => {}, commandOf: () => null });
  for (let i = 0; i < 4; i++) { sampler.next = sample({ availableBytes: GB, pressureLevel: 4, pressure: "critical", at: clock }, clock); await dog.tick(); await Bun.sleep(0); clock += 1_000; }
  expect(actions.notified.at(-1)?.culprit ?? null).toBeNull();
});

test("the watchdog reports how long to wait before its next look", async () => {
  const sampler = fakeSampler([row({ pid: 500, command: "/usr/local/maipai-stack serve" })]);
  const dog = new MemoryWatchdog({ sampler, actions: fakeActions(), now: () => 3_000_000, ownPid: 500, engineRoots: [], workerEntries: [], kill: () => {}, commandOf: () => null });
  sampler.next = sample({}, 3_000_000);
  await dog.tick();
  expect(dog.nextDelayMs()).toBe(5_000);
  sampler.next = sample({ availableBytes: reserve + 5 * GB }, 3_001_000);
  await dog.tick();
  expect(dog.nextDelayMs()).toBe(1_000);
});
