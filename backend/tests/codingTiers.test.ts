// COACH-PROFILE-01: the coding feature's levels as memory holds. Standard holds nothing, Boost holds the profile's working room,
// Max holds all that can be spared without ever going past the OS margin or the working margin.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly, admit, generatorsHeldByMode, getGovernorStatus, getMaxWindow, release, setShrinkLadderActions, startGovernor, type GovernorHandle } from "@/lib/governor";
import { __resetCodingTiersForTests, __setCodingReclaimForTests } from "@/lib/codingTier";
import { FEATURE_LEVELS, configureFeatureModes, releaseFeatureMode, resetFeatureModesForTests, setFeatureLevel } from "@/lib/featureModes";

const GB = 1_000_000_000;
const GiB = 1_073_741_824;
const headers = { "content-type": "application/json", "x-stack-caller": "test" };
type Answer = { lease: string; admitted: boolean; position: number | null; tier: string; bytes: number };
const post = (body: object) => app.request("/stack/v1/memory/admission-leases", { method: "POST", headers, body: JSON.stringify({ id: "coding-lane", ...body }) });
const take = async (tier: string) => (await (await post({ profile: "coding", tier })).json()) as Answer;
const renew = async (lease: string) => (await (await app.request(`/stack/v1/memory/admission-leases/${lease}/renew`, { method: "POST" })).json()) as Answer;
const drop = (lease: string) => app.request(`/stack/v1/memory/admission-leases/${lease}`, { method: "DELETE" });
const held = () => getGovernorStatus().loaded.filter((item) => item.id.startsWith("coding-tier")).reduce((sum, item) => sum + item.peakBytes, 0);
const chat = () => admit({ id: "chat", role: "chat", kind: "resident", class: "reserved", requestedBytes: 40 * GiB }) as Promise<GovernorHandle>;
const p128 = (freeBytes = 80 * GiB) => __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GiB, freeMemoryBytes: freeBytes, tier: "p128" });
const WORKING_MARGIN = 20 * GiB, OS_MARGIN = 8 * GiB;

const reset = async () => { (await import("@/routes/memory")).__resetLeasesForTests(); __resetCodingTiersForTests(); __resetGovernorForTests(); resetFeatureModesForTests(); };
beforeEach(async () => { await reset(); p128(); });
afterEach(reset);

test("the coding feature offers standard, boost and max", () => {
  expect(FEATURE_LEVELS.coding).toEqual(["standard", "boost", "max"]);
});

test("Standard holds no memory and no job waits", async () => {
  const got = await take("standard");
  expect(got).toMatchObject({ admitted: true, tier: "standard", bytes: 0 });
  expect(held()).toBe(0);
  expect(generatorsHeldByMode("max")).toBe(false);
  expect(getMaxWindow().state).toBe("none");
});

test("Boost holds the profile's working room once however many runs ask", async () => {
  const first = await take("boost");
  const second = await take("boost");
  expect(first).toMatchObject({ admitted: true, tier: "boost", bytes: 24 * GiB });
  expect(second.bytes).toBe(24 * GiB);
  expect(held()).toBe(24 * GiB);
  expect(generatorsHeldByMode("boost")).toBe(true);
  expect(getMaxWindow().state).toBe("none");
  await drop(first.lease);
  expect(held()).toBe(24 * GiB);
  await drop(second.lease);
  expect(held()).toBe(0);
  expect(generatorsHeldByMode("boost")).toBe(false);
});

test("a level is refused with a reason where the profile has no coding model", async () => {
  __setGovernorTuningForTestsOnly({ tier: "p16" });
  const response = await post({ profile: "coding", tier: "boost" });
  expect(response.status).toBe(503);
  expect((await response.json() as { error: string }).error).toContain("coding");
});

test("a coding lease names a level, never a byte count", async () => {
  expect((await post({ profile: "coding", tier: "boost", bytes: GiB })).status).toBe(400);
  expect((await post({ profile: "coding" })).status).toBe(400);
});

test("Max takes all that can be spared and never crosses either margin", async () => {
  await chat();
  const got = await take("max");
  expect(got).toMatchObject({ admitted: true, tier: "max" });
  // free 80 GiB - 20 GiB working margin = 60; budget 128 - 8 - 40 chat = 80. The smaller wins.
  expect(got.bytes).toBe(60 * GiB);
  expect(got.bytes).toBeLessThanOrEqual(80 * GiB - WORKING_MARGIN);
  expect(40 * GiB + held()).toBeLessThanOrEqual(128 * GiB - OS_MARGIN);
  expect(getMaxWindow().state).toBe("open");
});

test("Max is capped by the OS margin when free memory is plentiful", async () => {
  await chat();
  p128(128 * GiB);
  const got = await take("max");
  expect(got.bytes).toBe(128 * GiB - OS_MARGIN - 40 * GiB);
});

test("Max gives memory back on renew when the computer gets fuller", async () => {
  const got = await take("max");
  expect(got.bytes).toBe(60 * GiB);
  __setGovernorTuningForTestsOnly({ freeMemoryBytes: 30 * GiB });
  expect((await renew(got.lease)).bytes).toBe(10 * GiB);
});

test("Max waits when less than the Boost room can be spared", async () => {
  p128(30 * GiB);
  const got = await take("max");
  expect(got).toMatchObject({ admitted: false, bytes: 0 });
  expect(held()).toBe(0);
});

test("Max unloads idle models, keeps the coder, and holds new work but not chat and voice", async () => {
  const asked: string[] = [];
  __setCodingReclaimForTests({ busy: () => false, unload: async (id) => { asked.push(id); return true; } });
  await chat();
  await admit({ id: "vision", role: "vision", kind: "jit", requestedBytes: 4 * GiB });
  await admit({ id: "coding", role: "coding", kind: "jit", requestedBytes: 4 * GiB });
  const got = await take("max");
  expect(asked).toEqual(["vision"]);
  expect(await admit({ id: "picture", role: "image", kind: "generator", requestedBytes: 2 * GiB })).toMatchObject({ queued: true });
  expect(await admit({ id: "tts", role: "tts", kind: "resident", class: "reserved", requestedBytes: 2 * GiB })).not.toMatchObject({ queued: true });
  expect(getGovernorStatus().loaded.map((item) => item.id)).toContain("chat");
  await drop(got.lease);
  await Bun.sleep(10);
  expect(getMaxWindow().state).toBe("none");
  expect(getGovernorStatus().loaded.map((item) => item.id)).toContain("picture");
});

test("a Max level waits behind a household Max job", async () => {
  const video = await admit({ id: "video", role: "video", kind: "generator", tier: "max", requestedBytes: 10 * GiB }) as GovernorHandle;
  const got = await take("max");
  expect(got.admitted).toBe(false);
  release(video);
  await Bun.sleep(10);
  expect((await renew(got.lease)).admitted).toBe(true);
});

test("Boost and Max runs share one hold at the higher level, and fall back when the Max run ends", async () => {
  const boost = await take("boost");
  const max = await take("max");
  expect(held()).toBe(60 * GiB);
  await drop(max.lease);
  expect(held()).toBe(24 * GiB);
  expect(getMaxWindow().state).toBe("none");
  await drop(boost.lease);
  expect(held()).toBe(0);
});

test("an unrenewed Max level expires and gives everything back", async () => {
  const { __setLeaseTtlForTests } = await import("@/routes/memory");
  __setLeaseTtlForTests(40);
  try {
    await take("max");
    await Bun.sleep(70);
    expect(held()).toBe(0);
    expect(getMaxWindow().state).toBe("none");
    expect(generatorsHeldByMode("boost")).toBe(false);
  } finally { __setLeaseTtlForTests(null); }
});

test("a pinned coding level holds memory until it is released", async () => {
  const { codingFeature } = await import("@/lib/codingTier");
  configureFeatureModes({ now: Date.now, switchers: { coding: codingFeature.max }, boosters: { coding: codingFeature.boost } });
  await setFeatureLevel("coding", "boost", { held_by: "operator" });
  expect(held()).toBe(24 * GiB);
  await releaseFeatureMode("coding");
  expect(held()).toBe(0);
  await setFeatureLevel("coding", "max", { held_by: "operator", pinned: true });
  expect(held()).toBe(60 * GiB);
  await releaseFeatureMode("coding");
  expect(held()).toBe(0);
});

test("a waiting coding level never shrinks, restarts or unloads anything to make its own room", async () => {
  const shrinks: string[] = [];
  const unloads: string[] = [];
  setShrinkLadderActions({ busy: () => false, lastInteractiveAt: () => null, shrink: async (step) => { shrinks.push(step.kind); return "done"; }, restore: async () => "done" });
  await chat();
  await admit({ id: "judge", role: "judge", kind: "resident", requestedBytes: 6 * GiB });
  await admit({ id: "coding", role: "coding", kind: "jit", requestedBytes: 13 * GiB, yieldsToGenerators: true });
  p128(41 * GiB);
  expect((await take("boost")).admitted).toBe(false);
  const reader = { read: () => ({ totalBytes: 128 * GiB, freeBytes: 41 * GiB, availablePercent: 50, pressure: "normal" as const, degraded: false }), processMemoryBytes: () => null };
  const stop = startGovernor({ pid: -1, pollMs: 2, memoryReader: reader, unload: async (id) => { unloads.push(id); return true; }, restartChat: async () => { shrinks.push("restart"); return true; } });
  try { await Bun.sleep(40); } finally { stop(); }
  expect(shrinks).toEqual([]);
  expect(unloads).toEqual([]);
});
