import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { STARTER_ACCENT_GATE, STARTER_CLIP_QUALITY_GATE, STARTER_VOICES_PACK, STARTER_VOICE_SLOTS, clipMeasurementsPass, clipQualityPasses, listStarterVoices, starterClipFile, starterVoicesGate, startersFor, type StarterSlot } from "@/speech/starterVoices";
import { Voice } from "@/wire/voice";

/** A pinned clip whose measurements sit exactly on the gates (all three: the clip, its clone, and the accent of both). */
const atTheGates = (target: "american" | "british" = "american") => ({
  sha256: "a".repeat(64), bytes: 1000,
  quality: { ...STARTER_CLIP_QUALITY_GATE }, clone: { ...STARTER_CLIP_QUALITY_GATE },
  accent: { target, clip: STARTER_ACCENT_GATE, clone: STARTER_ACCENT_GATE },
});
const passedSlots = (): StarterSlot[] => STARTER_VOICE_SLOTS.map((slot) => ({ ...slot, gate: "passed" as const, clip: atTheGates(slot.country === "GB" ? "british" : "american") }));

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
    const passed = passedSlots();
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
    const passed = passedSlots();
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
      STARTER_VOICE_SLOTS.filter((slot) => slot.origin === "designed").slice(0, 1).map((slot) => ({ ...slot, gate: "passed" as const, clip: { ...atTheGates(slot.country === "GB" ? "british" : "american"), ...(quality ? { quality } : { quality: undefined }) } }));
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

  test("a clip lists only when its clone and the accent of both also reach the gates (2026-12-06: Lively storyteller's clone drifted to Australian, Clear and even's clone fell below the quality gate)", () => {
    const slot = STARTER_VOICE_SLOTS.find((entry) => entry.id === "starter-lively-storyteller")!;
    const listed = (clip: ReturnType<typeof atTheGates>) => listStarterVoices([{ ...slot, gate: "passed", clip }]).length;
    expect(listed(atTheGates("british"))).toBe(1);
    expect(listed({ ...atTheGates("british"), clone: { overall: STARTER_CLIP_QUALITY_GATE.overall - 0.1, background: 5 } })).toBe(0);
    expect(listed({ ...atTheGates("british"), clone: { overall: 5, background: STARTER_CLIP_QUALITY_GATE.background - 0.1 } })).toBe(0);
    expect(listed({ ...atTheGates("british"), accent: { target: "british", clip: 0.95, clone: STARTER_ACCENT_GATE - 0.05 } })).toBe(0);
    expect(listed({ ...atTheGates("british"), accent: { target: "british", clip: STARTER_ACCENT_GATE - 0.05, clone: 0.95 } })).toBe(0);
    expect(listed({ ...atTheGates("american") })).toBe(0); // the measured accent must be the one the slot promises (British slot, American target)
    const { clone: _clone, ...withoutClone } = atTheGates("british");
    expect(listed(withoutClone as ReturnType<typeof atTheGates>)).toBe(0);
    expect(clipMeasurementsPass(null, "british")).toBe(false);
  });
});

/** Every clip this Stack ships is real data: the file is there, is what the table says it is, and its measured scores reach the gates. */
describe("shipped starter voice clips (best of several designs, 2026-12-06)", () => {
  const designed = STARTER_VOICE_SLOTS.filter((slot) => slot.origin === "designed");
  const flac = (bytes: Buffer) => {
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("fLaC");
    const info = bytes.subarray(8, 8 + 34); // STREAMINFO: 20 bits sample rate, 3 bits channels - 1, 5 bits depth - 1, 36 bits total samples
    const rate = (info[10]! << 12) | (info[11]! << 4) | (info[12]! >> 4);
    const channels = ((info[12]! >> 1) & 7) + 1;
    const samples = (info[13]! & 15) * 2 ** 32 + info.readUInt32BE(14);
    return { rate, channels, seconds: samples / rate };
  };
  test("all ten designed slots ship a clip, and the Standard slot (the engine's own voice) ships none", () => {
    expect(designed).toHaveLength(10);
    for (const slot of designed) expect(slot.clip, slot.id).not.toBeNull();
    expect(STARTER_VOICE_SLOTS.find((slot) => slot.origin === "engine-default")?.clip).toBeNull();
  });
  test("each clip file is the one the table pins: sha256 and size match, 24 kHz mono FLAC, 6 to 30 seconds", () => {
    for (const slot of designed) {
      const bytes = readFileSync(starterClipFile(slot.id));
      expect(createHash("sha256").update(bytes).digest("hex"), slot.id).toBe(slot.clip!.sha256);
      expect(bytes.length, slot.id).toBe(slot.clip!.bytes);
      expect(bytes.length, `${slot.id} stays small`).toBeLessThan(700_000);
      const info = flac(bytes);
      expect(info.rate, slot.id).toBe(24000);
      expect(info.channels, slot.id).toBe(1);
      expect(info.seconds, slot.id).toBeGreaterThanOrEqual(6);
      expect(info.seconds, slot.id).toBeLessThanOrEqual(30);
    }
  });
  test("every shipped clip, and the clone made from it, measured clean (DNSMOS) and with the promised accent", () => {
    for (const slot of designed) {
      const clip = slot.clip!;
      expect(clipQualityPasses(clip.quality), `${slot.id} clip quality`).toBe(true);
      expect(clipQualityPasses(clip.clone), `${slot.id} clone quality`).toBe(true);
      expect(clip.accent?.target, slot.id).toBe(slot.country === "GB" ? "british" : "american");
      expect(clip.accent!.clip, `${slot.id} clip accent`).toBeGreaterThanOrEqual(STARTER_ACCENT_GATE);
      expect(clip.accent!.clone, `${slot.id} clone accent`).toBeGreaterThanOrEqual(STARTER_ACCENT_GATE);
      expect(clipMeasurementsPass(clip, clip.accent!.target), slot.id).toBe(true);
    }
  });
  test("no two slots ship the same clip", () => {
    expect(new Set(designed.map((slot) => slot.clip!.sha256)).size).toBe(designed.length);
  });
});
