import { afterEach, beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly, admit, getGovernorStatus, generatorsHeldByMode, release, type GovernorHandle } from "@/lib/governor";

const GB = 1_000_000_000;
const headers = { "content-type": "application/json", "x-stack-caller": "test" };
const createCodingLease = () => app.request("/stack/v1/memory/admission-leases", { method: "POST", headers, body: JSON.stringify({ id: "coding-lane", profile: "coding-max" }) });
const renew = (lease: string) => app.request(`/stack/v1/memory/admission-leases/${lease}/renew`, { method: "POST" });
const releaseLease = (lease: string) => app.request(`/stack/v1/memory/admission-leases/${lease}`, { method: "DELETE" });

beforeEach(async () => { (await import("@/routes/memory")).__resetLeasesForTests(); __resetGovernorForTests(); __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GB, freeMemoryBytes: 100 * GB, tier: "p128" }); });
afterEach(async () => { (await import("@/routes/memory")).__resetLeasesForTests(); __resetGovernorForTests(); });

test("coding-max lease queues behind a running 30 GB image job and is admitted when it ends", async () => {
  const image = await admit({ id: "fake-image", role: "image", kind: "generator", class: "burst", requestedBytes: 30 * GB }) as GovernorHandle;
  __setGovernorTuningForTestsOnly({ freeMemoryBytes: 30 * GB });
  const response = await createCodingLease();
  expect(response.status).toBe(202);
  const queued = await response.json() as { lease: string; admitted: boolean; position: number; reason: string };
  expect(queued).toMatchObject({ admitted: false, position: 1 });
  expect(queued.reason).toBeString();
  expect(queued.reason.length).toBeGreaterThan(0);
  const queuedMemory = await (await app.request("/stack/v1/memory")).json() as { admission_queue: Array<{ id: string }>; profile_leases: unknown[] };
  expect(JSON.stringify(queuedMemory)).not.toContain(queued.lease);
  expect(queuedMemory.admission_queue).toMatchObject([{ id: "coding-lease" }]);
  expect(generatorsHeldByMode("boost")).toBe(false);

  __setGovernorTuningForTestsOnly({ freeMemoryBytes: 100 * GB });
  release(image);
  await Bun.sleep(10);
  expect(await (await renew(queued.lease)).json()).toMatchObject({ renewed: true, admitted: true, position: null });
  expect(generatorsHeldByMode("boost")).toBe(true);
});

test("Boost and Max generators wait while coding-max lease holds, then run after release", async () => {
  const response = await createCodingLease();
  const { lease } = await response.json() as { lease: string };
  expect(generatorsHeldByMode("boost")).toBe(true);
  expect(await admit({ id: "boost-picture", role: "image", kind: "generator", tier: "boost", requestedBytes: 2 * GB })).toMatchObject({ queued: true });
  expect(generatorsHeldByMode("max")).toBe(true);
  expect(getGovernorStatus().loaded.map((item) => item.id)).not.toContain("boost-picture");
  await releaseLease(lease);
  await Bun.sleep(10);
  expect(generatorsHeldByMode("max")).toBe(false);
  expect(getGovernorStatus().loaded.map((item) => item.id)).toContain("boost-picture");
});

test("an unrenewed coding-max lease expires, frees its reservation and turns coding mode off", async () => {
  const { __setLeaseTtlForTests } = await import("@/routes/memory");
  __setLeaseTtlForTests(40);
  try {
    const response = await createCodingLease();
    const { lease } = await response.json() as { lease: string };
    expect(generatorsHeldByMode("boost")).toBe(true);
    await Bun.sleep(70);
    expect(generatorsHeldByMode("boost")).toBe(false);
    expect(getGovernorStatus().loaded.some((item) => item.id.startsWith("coding-tier:"))).toBe(false);
  } finally { __setLeaseTtlForTests(null); }
});

test("coding-max leaves reserved chat untouched", async () => {
  await admit({ id: "chat", role: "chat", kind: "resident", class: "reserved", requestedBytes: 20 * GB });
  const response = await createCodingLease();
  expect(response.status).toBe(200);
  expect(getGovernorStatus().loaded.find((item) => item.id === "chat")).toMatchObject({ class: "reserved", peakBytes: 20 * GB });
});

test("releasing one of two coding-max leases keeps coding mode active", async () => {
  const firstResponse = await createCodingLease();
  const first = await firstResponse.json() as { lease: string };
  const secondResponse = await createCodingLease();
  const second = await secondResponse.json() as { lease: string };
  expect(generatorsHeldByMode("max")).toBe(true);
  await releaseLease(first.lease);
  expect(generatorsHeldByMode("boost")).toBe(true);
  await releaseLease(second.lease);
  expect(generatorsHeldByMode("boost")).toBe(false);
});

test("memory reports coding-max leases without release ids", async () => {
  const response = await createCodingLease();
  const { lease } = await response.json() as { lease: string };
  const memory = await (await app.request("/stack/v1/memory")).json() as { profile_leases: Array<{ profile: string; bytes: number; admitted: boolean; expires_at: string }> };
  expect(memory.profile_leases).toHaveLength(1);
  expect(memory.profile_leases[0]).toMatchObject({ profile: "coding", tier: "max", admitted: true });
  expect(memory.profile_leases[0]!.bytes).toBeGreaterThan(0);
  expect(memory.profile_leases[0]!.expires_at).toBeString();
  expect(JSON.stringify(memory.profile_leases)).not.toContain(lease);
});
