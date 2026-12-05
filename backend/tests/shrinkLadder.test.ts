// SHRINK-LADDER-01 (owner directive 2026-12-05): a waiting job shrinks other roles. Every test runs on a fake ledger: the
// "memory" a poll reads is the model budget less what the ledger holds, and the ladder's hands are fakes that change the ledger.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  __resetGovernorForTests,
  __setGovernorTuningForTestsOnly,
  admit,
  forgetLoadedItem,
  getGovernorDecisions,
  getGovernorStatus,
  getReclaimSteps,
  getShrinkLadder,
  NEVER_FITS_MESSAGE,
  refreshMeasuredPeakById,
  release,
  setGovernorMemorySettings,
  setShrinkLadderActions,
  startGovernor,
  type GovernorHandle,
  type GovernorRequest,
  type LadderStep,
  type ShrinkLadderActions,
} from "@/lib/governor";
import { templateBehavior } from "@/lib/profileIds";
import { __resetHealthForTests } from "@/lib/health";

const GB = 1_073_741_824;
const TOTAL = 128 * GB;
const BUDGET = 120 * GB; // 128 GB less the 8 GB the OS keeps
const REDUCED_CHAT = 5_700_000_000;
const REDUCED_VOICE = templateBehavior("p128").reducedVoicePeakBytes;
const stops: Array<() => void> = [];

beforeEach(() => {
  __resetGovernorForTests();
  __setGovernorTuningForTestsOnly({ totalMemoryBytes: TOTAL, freeMemoryBytes: BUDGET, tier: "p128" });
  __resetHealthForTests();
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await Bun.sleep(5);
  __resetGovernorForTests();
});

const ledgerBytes = (): number => getGovernorStatus().loaded.reduce((sum, item) => sum + item.peakBytes, 0);
/** Free memory follows the ledger exactly, at normal pressure. */
const ledgerReader = { read: () => ({ totalBytes: TOTAL, freeBytes: BUDGET - ledgerBytes(), availablePercent: 50, pressure: "normal" as const, degraded: false }), processMemoryBytes: () => null };
const stepName = (step: LadderStep): string => step.kind === "pause" ? `pause:${step.role}` : step.kind;
const peakOf = (id: string): number | undefined => getGovernorStatus().loaded.find((item) => item.id === id)?.peakBytes;
const loadedIds = (): string[] => getGovernorStatus().loaded.map((item) => item.id).sort();

async function load(id: string, gb: number, extra: Partial<GovernorRequest> = {}): Promise<void> {
  const answer = await admit({ id, kind: "resident", requestedBytes: gb * GB, measuredPeakBytes: gb * GB, ...extra });
  expect("id" in answer).toBe(true);
  syncFree();
}
/** The ledger's free figure as a poll would read it (admissions alone do not lower it). */
function syncFree(): void { __setGovernorTuningForTestsOnly({ freeMemoryBytes: BUDGET - ledgerBytes() }); }
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "waiting"> {
  return Promise.race([promise, Bun.sleep(ms).then(() => "waiting" as const)]);
}

/** Fake hands that change the ledger the way the real swap, unload and start do. `failRestoreOnce` makes that step's first restore fail its check. */
function fakeLadder(options: { busy?: Set<string>; lastInteractiveAt?: () => number | null; failRestoreOnce?: string } = {}) {
  const shrinks: string[] = [];
  const restores: string[] = [];
  const sizes = new Map<string, number>();
  const original = new Map<string, number>();
  let failed = false;
  const actions: ShrinkLadderActions = {
    busy: (role) => options.busy?.has(role) ?? false,
    lastInteractiveAt: () => options.lastInteractiveAt?.() ?? null,
    shrink: async (step) => {
      shrinks.push(stepName(step));
      if (step.kind === "reduced") {
        original.set("chat", peakOf("chat")!); original.set("tts", peakOf("tts")!);
        refreshMeasuredPeakById("chat", REDUCED_CHAT); refreshMeasuredPeakById("tts", REDUCED_VOICE);
        return "done";
      }
      const role = step.kind === "pause" ? step.role : "chat";
      sizes.set(role, peakOf(role)!);
      forgetLoadedItem(role);
      return "done";
    },
    restore: async (step) => {
      restores.push(stepName(step));
      if (options.failRestoreOnce === stepName(step) && !failed) { failed = true; return "failed"; }
      if (step.kind === "reduced") {
        refreshMeasuredPeakById("chat", original.get("chat")!); refreshMeasuredPeakById("tts", original.get("tts")!);
        return "done";
      }
      const role = step.kind === "pause" ? step.role : "chat";
      const bytes = sizes.get(role)!;
      // The role comes back through an ordinary admission: "done" only when it is on the ledger again.
      const answer = await admit({ id: role, kind: "resident", requestedBytes: bytes, measuredPeakBytes: bytes });
      return "id" in answer ? "done" : "failed";
    },
  };
  return { actions, shrinks, restores };
}

/** The household from the 2026-12-05 report, rounded: chat 40, judge 6, voice 10, speech 2, embed 1 GB reserved (59 GB). */
async function residentHousehold(): Promise<void> {
  await load("chat", 40); await load("judge", 6); await load("tts", 10); await load("stt", 2); await load("embed", 1);
}

test("Boost with a warm coding model: coding goes, is not loaded back ahead of the job, and the job runs (the 2026-12-05 Boost wait)", async () => {
  const fake = fakeLadder();
  setShrinkLadderActions(fake.actions);
  await load("chat", 32); await load("judge", 3); await load("tts", 5); await load("stt", 2);
  expect("id" in await admit({ id: "coding", kind: "jit", requestedBytes: 30 * GB, measuredPeakBytes: 30 * GB, yieldsToGenerators: true })).toBe(true);
  syncFree();
  const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "boost", caller: "dev", requestedBytes: 46 * GB, measuredPeakBytes: 46 * GB });
  if (!("queued" in job)) throw new Error("the Boost job should wait while coding holds 30 GB");
  let codingBusy = true;
  let comeback: Awaited<ReturnType<typeof admit>> | null = null;
  stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader, unload: async (id) => {
    if (id !== "coding" || codingBusy) return false; // a coding request in flight: the unload declines (in-flight protection)
    await Bun.sleep(3); // the unload drains and stops the process; a poll can run meanwhile
    forgetLoadedItem("coding");
    // The next request of a coding chain arrives at once and asks to load the model again.
    comeback = await admit({ id: "coding", kind: "jit", requestedBytes: 30 * GB, measuredPeakBytes: 30 * GB, yieldsToGenerators: true });
    return true;
  } }));
  expect(await settleWithin(job.admitted, 60)).toBe("waiting"); // coding is busy: it finishes its request first
  expect(loadedIds()).toContain("coding");
  codingBusy = false;
  const handle = await settleWithin(job.admitted, 1000) as GovernorHandle;
  expect(handle).toMatchObject({ id: "video-worker", kind: "generator" });
  // The coding model asked to come back while the job waited: it was held behind the job, not let in ahead of it.
  expect(comeback).toMatchObject({ queued: true });
  expect(loadedIds()).not.toContain("coding");
  // Warm models alone made the room: chat, voice and the rest were never touched.
  expect(fake.shrinks).toEqual([]);
  expect(loadedIds()).toEqual(["chat", "judge", "stt", "tts", "video-worker"]);
  release(handle);
  const coding = await settleWithin((comeback as unknown as { admitted: Promise<unknown> }).admitted, 1000);
  expect(coding).toMatchObject({ id: "coding" });
});

test("setting off: the old race holds exactly (coding is loaded back ahead of the waiting Boost job)", async () => {
  const fake = fakeLadder();
  setShrinkLadderActions(fake.actions);
  setGovernorMemorySettings({ shrinkLadder: false });
  await load("chat", 32); await load("judge", 3); await load("tts", 5); await load("stt", 2);
  await admit({ id: "coding", kind: "jit", requestedBytes: 30 * GB, measuredPeakBytes: 30 * GB, yieldsToGenerators: true });
  syncFree();
  const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "boost", caller: "dev", requestedBytes: 46 * GB, measuredPeakBytes: 46 * GB });
  if (!("queued" in job)) throw new Error("expected the job to wait");
  const comebacks: Array<Awaited<ReturnType<typeof admit>>> = [];
  stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader, unload: async (id) => {
    if (id !== "coding") return false;
    await Bun.sleep(3); // the unload drains and stops the process; a poll can run meanwhile
    forgetLoadedItem("coding");
    comebacks.push(await admit({ id: "coding", kind: "jit", requestedBytes: 30 * GB, measuredPeakBytes: 30 * GB, yieldsToGenerators: true }));
    return true;
  } }));
  expect(await settleWithin(job.admitted, 150)).toBe("waiting");
  expect(comebacks.length).toBeGreaterThan(0);
  expect(comebacks.every((answer) => "id" in answer)).toBe(true);
  expect(fake.shrinks).toEqual([]);
});

test("setting off: a Max job too big for the room after chat is refused never_fits at once, as before", async () => {
  const fake = fakeLadder();
  setShrinkLadderActions(fake.actions);
  setGovernorMemorySettings({ shrinkLadder: false });
  await residentHousehold();
  const answer = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 85 * GB, measuredPeakBytes: 85 * GB });
  expect(answer).toEqual({ refused: true, reason: NEVER_FITS_MESSAGE });
  expect(fake.shrinks).toEqual([]);
});

for (const caller of ["dev", "household"] as const) {
  test(`Max (${caller}) with chat, judge, voice and speech reserved: Reduced and one pause make it fit, chat stays on`, async () => {
    const fake = fakeLadder();
    setShrinkLadderActions(fake.actions);
    await residentHousehold();
    // 85 GB: more than the 49 GB left after the reserved roles and the 20 GB margin, less than the 108 GB with everything off.
    const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "max", caller, requestedBytes: 85 * GB, measuredPeakBytes: 85 * GB });
    if (!("queued" in job)) throw new Error(`expected the Max job to wait, got ${JSON.stringify(job)}`);
    stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader }));
    const handle = await settleWithin(job.admitted, 1500) as GovernorHandle;
    expect(handle).toMatchObject({ id: "video-worker", tier: "max" });
    // Only the steps it needed, in ladder order: Reduced frees about 42 GB, the judge's 6 GB closes the gap. Chat was never turned off.
    expect(fake.shrinks).toEqual(["reduced", "pause:judge"]);
    expect(loadedIds()).toEqual(["chat", "embed", "stt", "tts", "video-worker"]);
    expect(getGovernorDecisions().map((row) => row.decision)).toEqual(expect.arrayContaining(["Reduced", "Paused"]));
    expect(getReclaimSteps("video-worker").some((row) => row.step === "ladder_shrink")).toBe(true);
    release(handle);
    await Bun.sleep(80);
    // Undone in reverse order, each checked back.
    expect(fake.restores).toEqual(["pause:judge", "reduced"]);
    expect(peakOf("chat")).toBe(40 * GB);
    expect(peakOf("judge")).toBe(6 * GB);
    expect(getShrinkLadder().taken).toEqual([]);
  });
}

test("never_fits only when the job cannot fit even with chat off and everything paused", async () => {
  setShrinkLadderActions(fakeLadder().actions);
  await residentHousehold();
  // 108 GB is the most this computer has with nothing else loaded (120 GB budget, 20 GB margin): 110 never fits.
  expect(await admit({ id: "too-big", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 110 * GB, measuredPeakBytes: 110 * GB })).toEqual({ refused: true, reason: NEVER_FITS_MESSAGE });
  const fits = await admit({ id: "just-fits", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 100 * GB, measuredPeakBytes: 100 * GB });
  expect(fits).toMatchObject({ queued: true });
});

test("the whole ladder down to chat off, then every step undone in reverse order and each role checked back (a failed check is tried again)", async () => {
  const fake = fakeLadder({ failRestoreOnce: "pause:judge" });
  setShrinkLadderActions(fake.actions);
  await residentHousehold();
  const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 100 * GB, measuredPeakBytes: 100 * GB });
  if (!("queued" in job)) throw new Error("expected the job to wait");
  stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader }));
  const handle = await settleWithin(job.admitted, 1500) as GovernorHandle;
  expect(handle).toMatchObject({ id: "video-worker" });
  expect(fake.shrinks).toEqual(["reduced", "pause:judge", "pause:tts", "pause:stt", "pause:embed", "chat_off"]);
  expect(loadedIds()).toEqual(["video-worker"]);
  // While the job runs, a chat request does not take the memory back: chat waits for the job.
  const chatBack = await admit({ id: "chat", kind: "resident", requestedBytes: REDUCED_CHAT, measuredPeakBytes: REDUCED_CHAT });
  expect(chatBack).toMatchObject({ queued: true });
  const { list } = await import("@/lib/health");
  expect(list().some((item) => item.code === "shrink-ladder-chat-off")).toBe(true);
  // The early chat request is withdrawn (its caller gave up); the ladder brings chat back itself.
  const { withdraw } = await import("@/lib/governor");
  withdraw("chat");
  release(handle);
  await Bun.sleep(150);
  expect(fake.restores).toEqual(["chat_off", "pause:embed", "pause:stt", "pause:tts", "pause:judge", "pause:judge", "reduced"]);
  expect(loadedIds()).toEqual(["chat", "embed", "judge", "stt", "tts"]);
  expect(peakOf("chat")).toBe(40 * GB);
  expect(peakOf("tts")).toBe(10 * GB);
  expect(getShrinkLadder().taken).toEqual([]);
  expect(list().some((item) => item.code === "shrink-ladder-chat-off")).toBe(false);
  expect(getGovernorDecisions().filter((row) => row.decision === "Restored")).toHaveLength(6);
});

test("a person's turn finishes first and a busy role is never shrunk: the job waits with the waiting status", async () => {
  const busy = new Set<string>(["judge"]);
  let interactiveAt: number | null = Date.now();
  const fake = fakeLadder({ busy, lastInteractiveAt: () => interactiveAt });
  setShrinkLadderActions(fake.actions);
  await residentHousehold();
  const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 85 * GB, measuredPeakBytes: 85 * GB });
  if (!("queued" in job)) throw new Error("expected the job to wait");
  stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader }));
  // Someone just chatted: nothing is shrunk yet, and the job says what it waits for.
  expect(await settleWithin(job.admitted, 60)).toBe("waiting");
  expect(fake.shrinks).toEqual([]);
  expect(getReclaimSteps("video-worker").at(-1)).toMatchObject({ step: "ladder_wait", itemId: "chat" });
  expect(getGovernorStatus().queue.map((row) => row.id)).toEqual(["video-worker"]);
  // The turn is over: Reduced goes ahead, but the judge is answering a request, so it is left alone and the job waits.
  interactiveAt = null;
  expect(await settleWithin(job.admitted, 80)).toBe("waiting");
  expect(fake.shrinks).toEqual(["reduced"]);
  expect(getReclaimSteps("video-worker").at(-1)).toMatchObject({ step: "ladder_wait", itemId: "judge" });
  expect(loadedIds()).toContain("judge");
  // The judge's request ends: it is paused and the job starts.
  busy.delete("judge");
  const handle = await settleWithin(job.admitted, 1000);
  expect(handle).toMatchObject({ id: "video-worker" });
  expect(fake.shrinks).toEqual(["reduced", "pause:judge"]);
});

test("a step that cannot be done is skipped for the next one, and the ladder never shrinks while another job runs", async () => {
  const fake = fakeLadder();
  const shrink = fake.actions.shrink;
  fake.actions.shrink = async (step) => (step.kind === "reduced" ? (fake.shrinks.push("reduced"), "failed") : shrink(step));
  setShrinkLadderActions(fake.actions);
  await residentHousehold();
  const running = await admit({ id: "picture-job", role: "image", kind: "generator", class: "burst", requestedBytes: 5 * GB, measuredPeakBytes: 5 * GB });
  expect("id" in running).toBe(true);
  syncFree();
  // 60 GB: with Reduced refused, the four pauses (19 GB) are exactly enough, so chat stays on.
  const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 60 * GB, measuredPeakBytes: 60 * GB });
  if (!("queued" in job)) throw new Error("expected the job to wait");
  stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader }));
  expect(await settleWithin(job.admitted, 60)).toBe("waiting");
  expect(fake.shrinks).toEqual([]); // the picture job runs: its memory comes back on its own first
  release(running as GovernorHandle);
  const handle = await settleWithin(job.admitted, 1500);
  expect(handle).toMatchObject({ id: "video-worker" });
  expect(fake.shrinks).toEqual(["reduced", "pause:judge", "pause:tts", "pause:stt", "pause:embed"]);
  expect(getGovernorDecisions().some((row) => row.decision === "Kept")).toBe(true);
  expect(loadedIds()).toEqual(["chat", "video-worker"]);
});

test("turning the setting off mid-job shrinks nothing more, and what was shrunk still comes back when the job ends", async () => {
  const fake = fakeLadder();
  setShrinkLadderActions(fake.actions);
  await residentHousehold();
  const job = await admit({ id: "video-worker", role: "video", kind: "generator", tier: "max", caller: "dev", requestedBytes: 85 * GB, measuredPeakBytes: 85 * GB });
  if (!("queued" in job)) throw new Error("expected the job to wait");
  stops.push(startGovernor({ pid: -1, pollMs: 2, memoryReader: ledgerReader }));
  const handle = await settleWithin(job.admitted, 1500) as GovernorHandle;
  expect(fake.shrinks).toEqual(["reduced", "pause:judge"]);
  setGovernorMemorySettings({ shrinkLadder: false });
  release(handle);
  await Bun.sleep(80);
  expect(fake.restores).toEqual(["pause:judge", "reduced"]);
  expect(loadedIds()).toEqual(["chat", "embed", "judge", "stt", "tts"]);
});
