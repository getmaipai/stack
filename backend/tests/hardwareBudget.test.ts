import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly, tierRoomBytes } from "@/lib/governor";
import { resetSupervisorForTests, setMachineTier } from "@/lib/supervisor";
import { hardwareRoutes } from "@/routes/hardware";
import { budgetSlots } from "@/lib/tiers";
import { clearModelsForTests, upsertModel } from "@/lib/modelStore";
import { __resetSettingsForTests, applyPendingSettings, updateSettings } from "@/settings";
import { writeFileSync } from "@/lib/fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GB = 1_000_000_000;
beforeEach(() => { __resetGovernorForTests(); __resetSettingsForTests(); clearModelsForTests(); __setGovernorTuningForTestsOnly({ totalMemoryBytes: 128 * GB, freeMemoryBytes: 20 * GB, tier: "p128" }); setMachineTier("p128"); });
afterEach(() => { __resetGovernorForTests(); resetSupervisorForTests(); clearModelsForTests(); __resetSettingsForTests(); setMachineTier(null); delete process.env.STACK_FIT_BINARY; });

describe("hardware budget (TIER-BUDGET-01)", () => {
  test("lists every level with a model from the tier room, not from memory free now", async () => {
    const res = await hardwareRoutes.request("/budget");
    expect(res.status).toBe(200);
    const body = await res.json() as { free_now_bytes: number; room_bytes: number; margin_bytes: number; reading_degraded: boolean; profile: string | null; slots: Array<{ category: string; tier: string; model: string | null; peak_bytes: number | null; basis: string | null; fits_ever: boolean }> };
    expect(body.free_now_bytes).toBe(20 * GB);
    expect(body.room_bytes).toBe(Math.round(tierRoomBytes()));
    expect(body.room_bytes).toBeGreaterThan(20 * GB);
    expect(body.profile).toBe("p128");
    expect(typeof body.margin_bytes).toBe("number");
    expect(typeof body.reading_degraded).toBe("boolean");
    const withPeak = body.slots.filter((row) => typeof row.peak_bytes === "number").map((row) => `${row.category}:${row.tier}`);
    for (const key of ["chat:reduced", "chat:standard", "pictures:standard", "pictures:boost", "pictures:max", "video:standard", "video:max", "music:standard", "voice:reduced", "voice:standard"]) expect(withPeak).toContain(key);
    for (const row of body.slots.filter((item) => item.peak_bytes !== null)) expect(row.basis === "measured" || row.basis === "estimated").toBe(true);
  });

  test("an empty level is listed with nulls, never omitted", () => {
    const slots = budgetSlots("p128", 72 * GB);
    // Video Boost is LTX-2.5 since 2026-11-22, so the empty example is music Boost.
    expect(slots.find((row) => row.category === "music" && row.tier === "boost")).toMatchObject({ model: null, peak_bytes: null, basis: null, fits_ever: false });
    expect(slots.find((row) => row.category === "music" && row.tier === "max")).toMatchObject({ model: null, peak_bytes: null });
  });

  test("fits_ever compares the peak with the level's cap", () => {
    const small = budgetSlots("p128", 40 * GB);
    expect(small.find((row) => row.category === "chat" && row.tier === "standard")?.fits_ever).toBe(false);
    expect(budgetSlots("p128", 60 * GB).find((row) => row.category === "chat" && row.tier === "standard")?.fits_ever).toBe(true);
    expect(small.find((row) => row.category === "chat" && row.tier === "max")?.peak_bytes ?? null).toBeNull();
  });

  test("role slot budget auto grows for negligible slots and reports governor refusal plainly", async () => {
    const fit = join(tmpdir(), `slot-fit-${process.pid}.sh`);
    writeFileSync(fit, '#!/bin/sh\nctx=0\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--ctx-size" ]; then shift; ctx="$1"; fi; shift; done\nif [ "$ctx" -le 40960 ]; then echo "model 10000 0 0"; elif [ "$ctx" -le 81920 ]; then echo "model 10000 400 0"; else echo "model 10000 400 0"; fi\n');
    const { chmodSync } = await import("node:fs"); chmodSync(fit, 0o755); process.env.STACK_FIT_BINARY = fit;
    upsertModel({ id: "qwen3-8b-instruct-q4-k-m", roles: ["chat"], source: "catalog", provenance: {}, revision: "r", sha256: "a".repeat(64), licence: "Apache-2.0", verifiedAt: new Date().toISOString(), modelPath: "/tmp/offline.gguf", engineRequirements: { engine: "llama-server" } });
    const response = await hardwareRoutes.request("/budget");
    const body = await response.json() as { role_slots: Array<{ role: string; slots: number; bytes_per_extra_slot: number | null; admission: { fits: boolean; message: string }; slots_reason: string }> };
    const chat = body.role_slots.find((row) => row.role === "chat")!;
    expect(chat.slots).toBe(1);
    expect(chat.bytes_per_extra_slot).not.toBeNull();
    expect(chat.admission.fits).toBe(false);
    expect(chat.admission.message).toContain("1 slots need");
  });
});
