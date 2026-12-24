// TALKFRAMES-NOFREEZE-01: a short per-picture talk-frames call (face lookup, head-crop gate: at most
// SHORT_TALK_FRAMES frames, about 1 s of compute) is not stopped for a chat, picture-question or voice
// request; a long call (many frames) still yields to them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heavyGate, PausableProcess, setProtectedPidProvider } from "@/lib/heavyGate";
import { __resetGovernorForTests } from "@/lib/governor";
import { LivePortraitService, SHORT_TALK_FRAMES, isShortTalkRequest, type LivePortraitDeps, type TalkWorkerRequest } from "@/liveportrait/liveportrait";
import type { WorkerHandle, WorkerRequest } from "@/imagetools/imageTools";

const PNG = (() => { const head = Buffer.alloc(24); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0); head.writeUInt32BE(13, 8); head.write("IHDR", 12); head.writeUInt32BE(256, 16); head.writeUInt32BE(256, 20); return new Uint8Array(head); })();
const children: Array<{ pid: number; kill(signal?: number | NodeJS.Signals): void }> = [];
const state = (pid: number) => Bun.spawnSync(["ps", "-o", "state=", "-p", String(pid)], { stdout: "pipe" }).stdout.toString().trim().slice(0, 1);
const isStopped = (pid: number) => state(pid) === "T";
async function until(condition: () => boolean, ms = 3000): Promise<boolean> { const end = Date.now() + ms; while (Date.now() < end) { if (condition()) return true; await Bun.sleep(10); } return condition(); }
function sleeper() { const child = Bun.spawn(["sleep", "120"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); children.push(child); return child; }

beforeEach(() => { heavyGate.reset(); process.env.STACK_ISOLATION_TAIL_MS = "2000"; setProtectedPidProvider(() => []); __resetGovernorForTests(); });
afterEach(() => { heavyGate.reset(); delete process.env.STACK_ISOLATION_TAIL_MS; for (const child of children.splice(0)) { try { child.kill("SIGCONT"); child.kill("SIGKILL"); } catch { /* gone */ } } __resetGovernorForTests(); });

function serviceWith(child: { pid: number; exited: Promise<number> }, seen: boolean[]): LivePortraitService {
  const dir = mkdtempSync(join(tmpdir(), "talknofreeze-"));
  const deps = {
    requirements: () => "requirements.txt", ensureSource: async () => {}, ensureEnvironment: async () => {}, ensureHelper: async () => null, modelPath: () => "/models/x", tmpDir: () => dir,
    sourceDir: () => "/src", recordRun: () => {}, lastRun: () => null, hold: async () => ({ release: () => {} }),
    spawn: async (): Promise<WorkerHandle> => ({
      exited: new Promise<number>(() => {}), kill: () => {}, pausable: new PausableProcess(child.pid, child.exited),
      send: async (request: WorkerRequest) => {
        await Bun.sleep(150); seen.push(isStopped(child.pid));
        const asked = request as unknown as TalkWorkerRequest; const frames = [...asked.lip.map((ratio) => ({ kind: "lip" as const, ratio })), ...asked.eye.map((ratio) => ({ kind: "eye" as const, ratio }))].map((frame, i) => { const file = join(asked.outdir, `f${i}.png`); writeFileSync(file, PNG); return { ...frame, file, ms: 1 }; });
        return { id: request.id, ok: true, width: 256, height: 256, sourceEye: 0.2, sourceLip: 0.2, ms: 1, frames } as never;
      },
    }),
  } as unknown as LivePortraitDeps;
  return new LivePortraitService(deps);
}

test("the short-call boundary", () => {
  expect(SHORT_TALK_FRAMES).toBe(4);
  expect(isShortTalkRequest({ lip: [0], eye: [0] })).toBe(true);
  expect(isShortTalkRequest({ lip: [0, 0.3, 0.7], eye: [0] })).toBe(true);
  expect(isShortTalkRequest({ lip: [0, 0.2, 0.4, 0.6, 0.8], eye: [] })).toBe(false);
});

test("a short talk-frames call is not stopped during chat, vision or voice; a long one is", async () => {
  for (const role of ["chat", "vision", "stt"]) {
    const child = sleeper();
    const seen: boolean[] = [];
    const service = serviceWith(child, seen);
    const end = heavyGate.begin(role);
    await service.run({ image: PNG, lip: [0, 0.5], eye: [0] });
    expect(seen).toEqual([false]);
    expect(isStopped(child.pid)).toBe(false);
    await Promise.race([service.run({ image: PNG, lip: [0, 0.2, 0.4, 0.6, 0.8, 1], eye: [0, 1] }), Bun.sleep(1000)]);
    expect(seen.at(-1)).toBe(true);
    end(); service.stop();
    expect(await until(() => !isStopped(child.pid))).toBe(true);
  }
});
