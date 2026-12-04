import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pictureWriterData, renderPicture } from "@/image/pictureWriter";
import type { StackMakeRequest } from "@maipai/spec/stack/ts/stack-make.js";

type Brief = Extract<StackMakeRequest, { job: "picture" }>["brief"];
const recipe = (pack: string) => readFileSync(join(import.meta.dir, "..", "src", "packs", pack, "recipes", "picture.md"), "utf8");
const KLEIN = pictureWriterData(recipe("flux3-image-klein"))!;
const description = "a readable fallback";

describe("picture writer data", () => {
  test("opts the Klein recipe in", () => expect(KLEIN).toEqual({ writer: "prose-paragraph" }));
  test("leaves other and unmarked recipes on the legacy path", () => {
    expect(pictureWriterData(recipe("minimax-h3-image"))).toBeNull();
    expect(pictureWriterData("{description}\n---measured---\nbench note")).toBeNull();
  });
  test("reports an unknown writer with the allowed id", () => {
    expect(() => pictureWriterData("{description}\n---measured---\nwriter: other")).toThrow('The writer line in recipes/picture.md names "other", which is not a known picture writer. Change it to: prose-paragraph.');
  });
});

describe("klein prose", () => {
  test("renders subject, first action, style, setting, light and mood in guide order", () => {
    const brief = { v: 1, subject: "a lighthouse", action: ["stands above the waves"], look: "watercolor painting", setting: "a rocky coast at golden hour", light: "Low golden sun from the right.", mood_cues: ["calm and still"] } satisfies NonNullable<Brief>;
    const out = renderPicture(brief, description, KLEIN);
    expect(out.text).toBe("A lighthouse stands above the waves. The style is watercolor painting. The setting is a rocky coast at golden hour. Low golden sun from the right. Calm and still.");
    expect(out.hints).toEqual(["brief_aspects:subject,action,setting,light,look,mood", "brief_version:1"]);
    expect(out.text.indexOf("A lighthouse")).toBeLessThan(out.text.indexOf("The style"));
    expect(out.text.indexOf("The style")).toBeLessThan(out.text.indexOf("The setting"));
    expect(out.text.indexOf("The setting")).toBeLessThan(out.text.indexOf("Low golden"));
    expect(out.text.indexOf("Low golden")).toBeLessThan(out.text.indexOf("Calm"));
  });
  test("ignores later actions, camera, and text-in-picture", () => {
    const brief = { v: 1, subject: "a gray cat", action: ["sits on a windowsill", "jumps down"], setting: "a sunny kitchen", camera: { framing: "close-up" }, text_in_picture: ["Rise & Shine"] } satisfies NonNullable<Brief>;
    const out = renderPicture(brief, description, KLEIN);
    expect(out.text).toBe("A gray cat sits on a windowsill. The setting is a sunny kitchen.");
    expect(out.text).not.toContain('"');
    expect(out.text).not.toContain("Rise");
    expect(out.hints).toEqual(["brief_aspects:subject,action,setting", "brief_version:1"]);
  });
  test("drops negations and whole-word avoid terms, recording their counts", () => {
    const brief = { v: 1, subject: "a plain wet road", setting: "a quiet street at night", light: "A street lamp lights the cars.", avoid: ["cars"] } satisfies NonNullable<Brief>;
    const out = renderPicture(brief, description, KLEIN);
    expect(out.text).toBe("A plain wet road. The setting is a quiet street at night.");
    expect(out.text).not.toMatch(/\bcars?\b/i);
    expect(out.hints).toContain("avoid_noted:1");
    const neg = renderPicture({ v: 1, subject: "a lighthouse", setting: "There is no furniture." }, description, KLEIN);
    expect(neg.text).toBe("A lighthouse.");
    expect(neg.hints).toContain("negation_removed:1");
  });
  test("returns the readable description if the brief lacks a subject or action", () => {
    expect(renderPicture({ v: 1, mood_cues: ["calm"] }, description, KLEIN)).toEqual({ text: description, hints: ["brief_version:1"] });
  });
});
