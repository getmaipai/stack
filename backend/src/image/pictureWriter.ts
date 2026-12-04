import type { StackMakeRequest } from "@maipai/spec/stack/ts/stack-make.js";
import { parseRecipe } from "@/lib/recipe";
import { keptSentences } from "@/video/promptWriter";

export type PictureWriterId = "prose-paragraph";
export interface PictureWriterData { writer: PictureWriterId }
type PictureBrief = Extract<StackMakeRequest, { job: "picture" }>["brief"];

/** Reads the optional picture writer marker from the recipe's measured section. */
export function pictureWriterData(recipeText: string): PictureWriterData | null {
  const { measured } = parseRecipe(recipeText);
  let writer: string | undefined;
  for (const line of (measured ?? "").split("\n")) {
    const match = /^writer:[ \t]*(.*)$/.exec(line.trim());
    if (match) writer = match[1]!.trim();
  }
  if (writer === undefined) return null;
  if (writer !== "prose-paragraph") {
    throw new Error(`The writer line in recipes/picture.md names "${writer}", which is not a known picture writer. Change it to: prose-paragraph.`);
  }
  return { writer };
}

const cap = (text: string): string => text.length ? text[0]!.toLocaleUpperCase() + text.slice(1) : text;
const sentence = (text: string): string => {
  const value = cap(text.trim());
  return /[.!?]$/.test(value) ? value : `${value}.`;
};
const NEGATION = /\b(no|not|never|without|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|won't|can't|cannot|avoid|nothing|none|neither|nor)\b/i;

export function renderPicture(brief: NonNullable<PictureBrief>, description: string, _data: PictureWriterData): { text: string; hints: string[] } {
  const aspects = ["subject", "action", "setting", "light", "look", "mood"].filter((name) => {
    if (name === "mood") return brief.mood_cues !== undefined;
    return (brief as Record<string, unknown>)[name] !== undefined;
  });
  const hints = new Set<string>(["brief_version:1"]);
  if (aspects.length) hints.add(`brief_aspects:${aspects.join(",")}`);
  if (brief.avoid?.length) hints.add(`avoid_noted:${brief.avoid.length}`);
  if (!brief.subject && !brief.action?.length) return { text: description, hints: ["brief_version:1"] };

  const raw = [
    brief.subject && brief.action?.[0] ? `${brief.subject} ${brief.action[0]}` : brief.subject ?? brief.action?.[0],
    brief.look ? `The style is ${brief.look}` : undefined,
    brief.setting ? `The setting is ${brief.setting}` : undefined,
    brief.light,
    ...(brief.mood_cues ?? []),
  ].filter((value): value is string => Boolean(value));
  let removed = 0;
  const avoid = brief.avoid ?? [];
  const rendered = raw.flatMap((value) => {
    const ready = sentence(value);
    if (keptSentences(ready).sentences.length === 0) { removed++; return []; }
    if (avoid.some((term) => term && new RegExp(`\\b${term.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "i").test(ready))) return [];
    return [ready];
  });
  if (removed) hints.add(`negation_removed:${removed}`);
  if (rendered.length === 0) return { text: description, hints: ["brief_version:1"] };
  return { text: rendered.join(" "), hints: [...hints].sort() };
}
