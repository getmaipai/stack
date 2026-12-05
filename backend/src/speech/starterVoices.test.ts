import { describe, expect, test } from "bun:test";
import { STARTER_VOICES_PACK, STARTER_VOICE_SLOTS, listStarterVoices, starterVoicesGate } from "@/speech/starterVoices";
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
  test("six slots come from CC0 donations and four are synthetic, one is the standard voice", () => {
    const count = (kind: string) => STARTER_VOICE_SLOTS.filter((slot) => slot.origin === kind).length;
    expect(count("donation")).toBe(6);
    expect(count("synthetic")).toBe(4);
    expect(count("engine-default")).toBe(1);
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
