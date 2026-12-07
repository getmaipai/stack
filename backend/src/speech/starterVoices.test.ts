import { describe, expect, test } from "bun:test";
import { STARTER_CLIP_QUALITY_GATE, STARTER_VOICES_PACK, STARTER_VOICE_SLOTS, clipQualityPasses, listStarterVoices, starterVoicesGate, startersFor } from "@/speech/starterVoices";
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
  test("ten slots are VoxCPM2 designed voices (a plain description, no recorded person) and one is the standard voice", () => {
    const count = (kind: string) => STARTER_VOICE_SLOTS.filter((slot) => slot.origin === kind).length;
    expect(count("designed")).toBe(10);
    expect(count("engine-default")).toBe(1);
    for (const slot of STARTER_VOICE_SLOTS.filter((entry) => entry.origin === "designed")) {
      expect(slot.design?.description).toMatch(/^an? .*(American|British|English).*accent/);
      expect(slot.design?.description).toContain("not reading aloud");
      expect(["US", "GB"]).toContain(slot.country);
      expect(["female", "male"]).toContain(slot.gender);
    }
  });
  test("the designed voices cover American and British, female and male", () => {
    const kinds = new Set(STARTER_VOICE_SLOTS.filter((slot) => slot.origin === "designed").map((slot) => `${slot.country}-${slot.gender}`));
    expect([...kinds].sort()).toEqual(["GB-female", "GB-male", "US-female", "US-male"]);
  });
  test("a listed starter voice is rendered by VoxCPM2, never Chatterbox", () => {
    const passed = STARTER_VOICE_SLOTS.map((slot) => ({ ...slot, gate: "passed" as const, clip: { sha256: "a".repeat(64), bytes: 1000, quality: { ...STARTER_CLIP_QUALITY_GATE } } }));
    for (const row of listStarterVoices(passed)) {
      expect(row.engine).toBe("voxcpm2");
      expect(row.tts?.engine).toBe("voxcpm2");
      expect(row.licence).toBeNull(); // designed by the engine: no third-party recording, so no licence to carry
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
    const passed = STARTER_VOICE_SLOTS.map((slot) => ({ ...slot, gate: "passed" as const, clip: { sha256: "a".repeat(64), bytes: 1000, quality: { ...STARTER_CLIP_QUALITY_GATE } } }));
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

  test("a pinned clip lists only when its measured speech quality reaches the gate (2026-12-06: a noisy designed clip is copied, and made worse, by every clone)", () => {
    const pinned = (quality?: { overall: number; background: number }) =>
      STARTER_VOICE_SLOTS.filter((slot) => slot.origin === "designed").slice(0, 1).map((slot) => ({ ...slot, gate: "passed" as const, clip: { sha256: "b".repeat(64), bytes: 1000, ...(quality ? { quality } : {}) } }));
    expect(listStarterVoices(pinned())).toHaveLength(0); // never measured
    expect(listStarterVoices(pinned({ overall: STARTER_CLIP_QUALITY_GATE.overall - 0.1, background: 5 }))).toHaveLength(0);
    expect(listStarterVoices(pinned({ overall: 5, background: STARTER_CLIP_QUALITY_GATE.background - 0.1 }))).toHaveLength(0);
    expect(listStarterVoices(pinned({ ...STARTER_CLIP_QUALITY_GATE }))).toHaveLength(1);
    expect(clipQualityPasses(undefined)).toBe(false);
    expect(clipQualityPasses({ overall: Number.NaN, background: 5 })).toBe(false);
  });
  test("the gate sits between the clips that measured noisy and the ones that measured clean (DNSMOS P.835, 1 to 5)", () => {
    expect(STARTER_CLIP_QUALITY_GATE.overall).toBeGreaterThan(2.9);
    expect(STARTER_CLIP_QUALITY_GATE.background).toBeGreaterThan(3.5);
    expect(STARTER_CLIP_QUALITY_GATE.overall).toBeLessThanOrEqual(3.3);
    expect(STARTER_CLIP_QUALITY_GATE.background).toBeLessThanOrEqual(4.0);
  });
});
