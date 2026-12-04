import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type WriterInput, writePrompt, writerData } from "@/video/promptWriter";

const packFile = (pack: string): string => readFileSync(join(import.meta.dir, "..", "src", "packs", pack, "recipes", "clip.md"), "utf8");
const LTX = writerData(packFile("ltx-2-5-bf16-distilled-mlx-max"))!;
const base: WriterInput = { description: "a dog", seconds: 5, startPicture: false, endPicture: false };
const dogBrief = { v: 1 as const, subject: "a brown dog with a white chest", action: ["trots along the waterline", "stops and shakes off"], setting: "a quiet beach at sunrise", light: "Low sun from the left, soft and golden.", camera: { framing: "wide", move: "slowly pushes in", after: "The dog fills the frame." }, mood_cues: ["ears up and tail wagging"] };

describe("LTX brief paragraph", () => {
  test("renders the canonical dog brief in guide order", () => {
    const out = writePrompt({ ...base, brief: dogBrief, sound: "Gentle waves wash the shore." }, LTX);
    expect(out.text).toBe("A wide shot. A brown dog with a white chest trots along the waterline, then stops and shakes off. The scene takes place in a quiet beach at sunrise. Low sun from the left, soft and golden. Ears up and tail wagging. The camera slowly pushes in. The dog fills the frame. Gentle waves wash the shore.");
    expect(out.hints).toEqual(["brief_aspects:subject,action,setting,light,camera,mood", "brief_version:1"]);
    expect(out.text).not.toContain("Quiet room tone");
  });
  test("voices without dialogue do not invent quoted speech and sound precedes dialogue", () => {
    const out = writePrompt({ ...base, brief: { v: 1, subject: "two people", action: ["face each other across a table, one on the left and one on the right of the frame"], setting: "a small kitchen in the morning", light: "Soft window light from the left.", camera: { framing: "medium" }, mood_cues: ["jaws tight", "hands gesturing"] }, sound: "A refrigerator hums and a kettle ticks." }, LTX);
    expect(out.text).not.toContain('"'); expect(out.text.endsWith("A refrigerator hums and a kettle ticks.")).toBe(true);
    const dialogue = writePrompt({ ...base, seconds: 6, brief: { v: 1, subject: "Marlow", action: ["looks up toward the window"] }, sound: "Steady rain taps the glass.", dialogue: [{ speaker: "Marlow", text: "Not tonight, kid." }] }, LTX);
    expect(dialogue.text.indexOf("Steady rain")).toBeLessThan(dialogue.text.lastIndexOf("Marlow says"));
    expect(dialogue.text.endsWith('Marlow says quietly, with the lips parting only slightly, "Not tonight, kid."')).toBe(true);
  });
  test("filters avoid terms and brief negations", () => {
    const out = writePrompt({ ...base, brief: { v: 1, subject: "a plain wet road", setting: "a quiet street at night", light: "One street lamp glows overhead, warm and steady.", avoid: ["cars"] } }, LTX);
    expect(out.text).not.toMatch(/\bcars?\b/i); expect(out.text).not.toMatch(/\bno\s/i); expect(out.hints).toContain("avoid_noted:1");
    const lamp = writePrompt({ ...base, brief: { v: 1, subject: "a plain wet road", light: "A street lamp lights the cars.", avoid: ["cars"] } }, LTX);
    expect(lamp.text).not.toContain("cars");
    const neg = writePrompt({ ...base, brief: { v: 1, subject: "a dog", setting: "There is no furniture." } }, LTX);
    expect(neg.text).not.toContain("furniture"); expect(neg.hints).toContain("negation_removed:1");
  });
  test("renders Unicode dialogue verbatim", () => {
    const out = writePrompt({ ...base, brief: { v: 1, subject: "Lucia" }, dialogue: [{ speaker: "Lucia", text: "Buenos días, mamá", language: "es" }] }, LTX);
    expect(out.text).toContain('Lucia says quietly, with the lips parting only slightly, "Buenos días, mamá".');
  });
  test("keeps no-brief golden bytes and records an empty brief", () => {
    const golden = writePrompt({ ...base, dialogue: [{ speaker: "Ana", text: "It was my grandmother's." }] }, LTX);
    expect(golden.text).toBe('a dog Ana says quietly, with the lips parting only slightly, "It was my grandmother\'s." Quiet room tone fills the background.');
    const empty = writePrompt({ ...base, brief: { v: 1 } }, LTX);
    expect(empty.text).toBe("a dog Quiet room tone fills the background.");
    expect(empty.hints).toEqual(["brief_version:1"]);
  });
  test("validates declared order and renders custom order", () => {
    const recipe = packFile("ltx-2-5-bf16-distilled-mlx-max");
    expect(() => writerData(recipe.replace("order: look,scale,subject,setting,light,mood,camera,after,sound,dialogue", "order: banana"))).toThrow('recipes/clip.md has an order line naming "banana", which is not a known section. Use only: look, scale, subject, setting, light, mood, camera, after, sound, dialogue, each once.');
    const custom = writerData(recipe.replace("order: look,scale,subject,setting,light,mood,camera,after,sound,dialogue", "order: sound,subject"))!;
    expect(writePrompt({ ...base, brief: { v: 1, subject: "a dog" }, sound: "Soft rain falls." }, custom).text).toBe("Soft rain falls. A dog.");
  });
  test("drops keep-it-clean negation while preserving the positive subject", () => {
    const out = writePrompt({ ...base, description: "a dog. no laugh track, no music, only one character speaks at a time." }, LTX);
    expect(out.text).toBe("a dog. Quiet room tone fills the background."); expect(out.hints).toEqual(["negation_removed:1"]);
  });
});
