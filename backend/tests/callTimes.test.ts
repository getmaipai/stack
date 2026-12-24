// CALLTIME-LOG-01: one local record per call the Stack serves (operation, role,
// wall, queue and frozen seconds, outcome). Hermetic: sleeper children stand in
// for a worker. The privacy test scans every record the run wrote.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { CALL_TIME_KEYS, callTimeName, pruneCallTimes, readCallTimes, summarizeCallTimes } from "@/lib/callTimeRecords";
import { __setCallTimesDirForTests, recordCall } from "@/lib/callTimes";
import { heavyGate, PausableProcess, setProtectedPidProvider } from "@/lib/heavyGate";
import { __resetJobsForTests, createJob, finishJob } from "@/lib/jobs";

const children: Array<{ pid: number; kill(signal?: number | NodeJS.Signals): void }> = [];
let dir = "";
beforeEach(() => {
  heavyGate.reset(); __resetJobsForTests(); setProtectedPidProvider(() => []);
  process.env.STACK_ISOLATION_TAIL_MS = "50";
  dir = mkdtempSync(join(dataDir, "calltimes-test-"));
  __setCallTimesDirForTests(dir);
});
afterEach(() => {
  heavyGate.reset(); __resetJobsForTests();
  delete process.env.STACK_ISOLATION_TAIL_MS;
  for (const child of children.splice(0)) { try { child.kill("SIGCONT"); child.kill("SIGKILL"); } catch { /* gone */ } }
  __setCallTimesDirForTests(null);
  try { chmodSync(dir, 0o700); } catch { /* gone */ }
  rmSync(dir, { recursive: true, force: true });
});

const sleeper = () => { const child = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); children.push(child); return child; };
const all = () => readCallTimes(dir);

test("a call frozen for a known time records those frozen seconds", async () => {
  const child = sleeper();
  const job = createJob({ kind: "image.generate", role: "image" });
  const lease = heavyGate.attach({ role: "image", jobId: job.id, worker: new PausableProcess(child.pid, (child as unknown as { exited: Promise<number> }).exited) });
  await Bun.sleep(100);
  const end = heavyGate.begin("chat");
  await Bun.sleep(600);
  end();
  await Bun.sleep(400); // the tail, then the worker continues
  lease.detach();
  finishJob(job.id, { ok: true });
  const mine = all().filter((record) => record.operation === "image.generate");
  expect(mine).toHaveLength(1);
  const record = mine[0]!;
  expect(record.role).toBe("image");
  expect(record.outcome).toBe("ok");
  expect(record.frozen_s).toBeGreaterThan(0.5);
  expect(record.frozen_s).toBeLessThan(1.3);
  expect(record.wall_s).toBeGreaterThanOrEqual(record.frozen_s);
  expect(record.queue_s).toBe(0);
  // the chat request itself is one record too
  const chat = all().filter((entry) => entry.role === "chat");
  expect(chat).toHaveLength(1);
  expect(chat[0]!.wall_s).toBeGreaterThan(0.5);
  expect(chat[0]!.frozen_s).toBe(0);
});

test("a failed and a cancelled job record their outcome", () => {
  const failed = createJob({ kind: "video.generate", role: "video" });
  finishJob(failed.id, { ok: false, reason: "boom" });
  const outcomes = Object.fromEntries(all().map((record) => [record.operation, record.outcome]));
  expect(outcomes["video.generate"]).toBe("error");
});

test("no record holds a picture, a prompt, a name or an over-long string", async () => {
  const markers = ["PROMPT-MARKER-zq81", "PICTURE-MARKER-b64-qq7", "family-photo-of-grandma.png", "Grandma Rosalind"];
  const job = createJob({ kind: "image.generate", role: "image", input: { prompt: markers[0], image: markers[1], path: markers[2], person: markers[3] } });
  finishJob(job.id, { ok: true, result: { file: markers[2], caption: markers[0] } });
  const end = heavyGate.begin("vision"); end("cancelled");
  recordCall({ operation: markers[2]!.repeat(3), role: markers[3]!, wallMs: 1500, queueMs: 200, frozenMs: 0, outcome: "ok" });
  recordCall({ operation: "ok.name", role: "chat", wallMs: -5, queueMs: Number.NaN, frozenMs: 9e12, outcome: "weird" as never });
  const long = createJob({ kind: "x".repeat(300), role: "y".repeat(80) }); finishJob(long.id, { ok: true });
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  expect(files.length).toBeGreaterThan(0);
  let lines = 0;
  for (const name of files) {
    for (const line of readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean)) {
      lines++;
      for (const marker of markers) expect(line).not.toContain(marker);
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(record).sort()).toEqual([...CALL_TIME_KEYS].sort());
      for (const value of Object.values(record)) { if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(40); else expect(Number.isFinite(value)).toBe(true); }
      expect(["ok", "error", "cancelled"]).toContain(record.outcome as string);
      expect(record.wall_s as number).toBeGreaterThanOrEqual(0);
    }
  }
  expect(lines).toBeGreaterThanOrEqual(5);
  expect(callTimeName("Grandma Rosalind")).toBe("other");
});

test("records older than seven days are removed, newer ones stay", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  const day = (back: number) => new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10);
  for (const back of [0, 3, 6, 7, 8, 30]) writeFileSync(join(dir, `${day(back)}.jsonl`), "{}\n");
  writeFileSync(join(dir, "notes.txt"), "not ours");
  const removed = pruneCallTimes(dir, now);
  const left = readdirSync(dir).sort();
  expect(removed).toBe(2);
  expect(left).toContain(`${day(6)}.jsonl`); expect(left).toContain(`${day(7)}.jsonl`);
  expect(left).not.toContain(`${day(8)}.jsonl`); expect(left).not.toContain(`${day(30)}.jsonl`);
  expect(left).toContain("notes.txt");
});

test("a folder that cannot be written never fails the call", () => {
  const blocker = join(dir, "blocker"); writeFileSync(blocker, "a file, so nothing can be created under it");
  __setCallTimesDirForTests(join(blocker, "calltimes"));
  const job = createJob({ kind: "image.generate", role: "image" });
  expect(() => finishJob(job.id, { ok: true })).not.toThrow();
  const end = heavyGate.begin("chat");
  expect(() => end()).not.toThrow();
  expect(() => recordCall({ operation: "a", role: "chat", wallMs: 1, queueMs: 0, frozenMs: 0, outcome: "ok" })).not.toThrow();
  expect(existsSync(join(blocker, "calltimes"))).toBe(false);
});

test("the summary gives count, median and p95 per operation", () => {
  const at = "2026-12-24T10:00:00.000Z";
  const records = [1, 2, 3, 4, 100].map((wall) => ({ at, operation: "image.cutout", role: "image-tools", wall_s: wall, queue_s: wall / 10, frozen_s: wall / 2, outcome: "ok" as const }));
  const rows = summarizeCallTimes(records);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ operation: "image.cutout", count: 5, wall: { median: 3, p95: 100 }, frozen: { median: 1.5 } });
  mkdirSync(dir, { recursive: true });
});
