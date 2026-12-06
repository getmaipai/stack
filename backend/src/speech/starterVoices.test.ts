import { describe, expect, test } from "bun:test";
import { STARTER_VOICES_PACK, STARTER_VOICE_SLOTS, listStarterVoices, starterVoicesGate, startersFor } from "@/speech/starterVoices";
import { Voice } from "@/wire/voice";

describe("starter voices pack (VOICES-02b)", () => {
  test("the pack is named starter-voices and holds eleven slots with plain labels and unique ids", () => {
    expect(STARTER_VOICES_PACK).toBe("starter-voices");
    expect(STARTER_VOICE_SLOTS).toHaveLength(11);
    expect(new Set(STARTER_VOICE_SLOTS.map((slot) => slot.id)).size).toBe(11);
    for (const slot of STARTER_VOICE_SLOTS) {
      expect(slot.id.startsWith("starter-")).toBe(true);
      expect(slot.label.length).toBeGreaterThan(3);
      expect(slot.detail.length).toBeGreaterThan(3);
    }
  });
  test("ten slots are clean recorded reference clips (VCTK, CC-BY-4.0) and one is the standard voice; no donation and no synthetic clip", () => {
    const count = (kind: string) => STARTER_VOICE_SLOTS.filter((slot) => slot.origin === kind).length;
    expect(count("reference")).toBe(10);
    expect(count("engine-default")).toBe(1);
    for (const slot of STARTER_VOICE_SLOTS.filter((entry) => entry.origin === "reference")) {
      expect(slot.reference?.corpus).toBe("vctk");
      expect(slot.reference?.speaker).toMatch(/^p\d{3}$/);
      expect(["US", "GB"]).toContain(slot.country);
      expect(["female", "male"]).toContain(slot.gender);
    }
  });
  test("the reference clips cover American and British, female and male", () => {
    const kinds = new Set(STARTER_VOICE_SLOTS.filter((slot) => slot.origin === "reference").map((slot) => `${slot.country}-${slot.gender}`));
    expect([...kinds].sort()).toEqual(["GB-female", "GB-male", "US-female", "US-male"]);
  });
  test("a listed starter voice is rendered by VoxCPM2, never Chatterbox", () => {
    const passed = STARTER_VOICE_SLOTS.map((slot) => ({ ...slot, gate: "passed" as const, clip: { sha256: "a".repeat(64), bytes: 1000 } }));
    for (const row of listStarterVoices(passed)) {
      expect(row.engine).toBe("voxcpm2");
      expect(row.tts?.engine).toBe("voxcpm2");
      expect(row.licence).toBe("CC-BY-4.0");
    }
    for (const row of listStarterVoices(passed, "voxcpm2-reduced")) expect(row.engine).toBe("voxcpm2-reduced");
    expect(JSON.stringify(listStarterVoices(passed))).not.toMatch(/chatterbox/i);
  });
  test("starter voices are listed with the VoxCPM2 engines and not with Chatterbox", () => {
    expect(startersFor("voxcpm2")).toBe(true);
    expect(startersFor("voxcpm2-reduced")).toBe(true);
    expect(startersFor("chatterbox-turbo")).toBe(false);
    expect(startersFor("pocket")).toBe(false);
  });
  test("a voice is listed only after its listening gate passed and its clip is pinned; today none is", () => {
    expect(starterVoicesGate().passed).toBe(0);
    expect(listStarterVoices()).toEqual([]);
    const passed = STARTER_VOICE_SLOTS.map((slot) => ({ ...slot, gate: "passed" as const, clip: { sha256: "a".repeat(64), bytes: 1000 } }));
    const rows = listStarterVoices(passed);
    expect(rows).toHaveLength(10); // the Standard slot is the engine's own default row, never listed twice
    for (const row of rows) {
      expect(row.source).toBe("starter");
      expect(Voice.parse(row).audience).toBeDefined();
      expect(row.group).toBe("standard");
    }
  });
  test("a passed slot without a pinned clip is not listed", () => {
    const slot = { ...STARTER_VOICE_SLOTS[1]!, gate: "passed" as const, clip: null };
    expect(listStarterVoices([slot])).toEqual([]);
  });
});
