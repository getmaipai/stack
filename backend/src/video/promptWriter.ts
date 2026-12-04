// VF-PROMPT-01: the per-engine clip prompt writer. A pure function that turns the typed clip request into the prompt text one engine wants,
// driven by the pack's recipes/clip.md data lines. Home never writes an engine's prompt. Not wired into dispatch yet.
import { parseRecipe } from "@/lib/recipe";
import type { StackMakeRequest } from "@maipai/spec/stack/ts/stack-make.js";

export type PromptWriterId = "h3-sectioned" | "ltx-paragraph";
export const PROMPT_WRITER_VERSIONS: Record<PromptWriterId, string> = { "h3-sectioned": "1", "ltx-paragraph": "1" };

export interface WriterDialogue { speaker: string; text: string; language?: string | undefined }
export interface WriterInput {
  description: string;
  dialogue?: readonly WriterDialogue[] | undefined;
  seconds: number;
  startPicture: boolean;
  endPicture: boolean;
  /** The film's look paragraph: put first and repeated byte for byte in every shot. */
  look?: string | undefined;
  /** One positive sentence naming the place's sound bed and at most two events. Replaces the pack's fixed soundscape line when present. */
  sound?: string | undefined;
  brief?: Extract<StackMakeRequest, { job: "clip" }>["brief"] | undefined;
}
export interface WriterData { writer: PromptWriterId; delivery: string; leadIn: string; soundscape: string; order?: string[]; scaleTemplate?: string; settingTemplate?: string; lightTemplate?: string; cameraTemplate?: string; cutPhrase?: string }
export interface WrittenPrompt { text: string; writer: { id: PromptWriterId; version: string }; hints: string[] }

const WRITER_IDS: readonly PromptWriterId[] = ["h3-sectioned", "ltx-paragraph"];
const NEGATION = /\b(no|not|never|without|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|won't|can't|cannot|avoid|nothing|none|neither|nor)\b/i;
const CLIP_MD = "recipes/clip.md";
const SECTIONS = ["look", "scale", "subject", "setting", "light", "mood", "camera", "after", "sound", "dialogue"] as const;

/** Reads the `name: value` lines after `---measured---`. Null when there is no `writer:` line (the legacy passthrough stays). */
export function writerData(recipeText: string): WriterData | null {
  const { measured } = parseRecipe(recipeText);
  const values = new Map<string, string>();
  for (const line of (measured ?? "").split("\n")) {
    const match = /^(writer|delivery|lead_in|soundscape|order|scale_template|setting_template|light_template|camera_template|cut_phrase):[ \t]*(.*)$/.exec(line.trim());
    if (match) values.set(match[1]!, match[2]!.trim());
  }
  const writer = values.get("writer");
  if (writer === undefined) return null;
  if (!(WRITER_IDS as readonly string[]).includes(writer)) {
    throw new Error(`The writer line in ${CLIP_MD} names "${writer}", which is not a known prompt writer. Change it to one of: ${WRITER_IDS.join(", ")}.`);
  }
  for (const key of ["delivery", "lead_in", "soundscape"] as const) {
    if (!values.get(key)) throw new Error(`${CLIP_MD} has a writer line but no ${key}: line. Add a "${key}: ..." line after the ---measured--- marker.`);
  }
  const order = (values.get("order") ?? SECTIONS.join(",")).split(",").map((s) => s.trim());
  const seen = new Set<string>();
  for (const name of order) {
    if (!(SECTIONS as readonly string[]).includes(name) || seen.has(name)) throw new Error(`recipes/clip.md has an order line naming "${name}", which is not a known section. Use only: ${SECTIONS.join(", ")}, each once.`);
    seen.add(name);
  }
  return { writer: writer as PromptWriterId, delivery: values.get("delivery")!, leadIn: values.get("lead_in")!, soundscape: values.get("soundscape")!, order, scaleTemplate: values.get("scale_template") ?? "A {framing} shot.", settingTemplate: values.get("setting_template") ?? "The scene takes place in {setting}.", lightTemplate: values.get("light_template") ?? "{light}", cameraTemplate: values.get("camera_template") ?? "The camera {move}.", cutPhrase: values.get("cut_phrase") ?? "Cut to" };
}

const twoDecimals = (seconds: number): string => seconds.toFixed(2);

/** The first-frame or first-and-last-frame instruction line, or null for a text-only clip. */
function instructionLine(input: WriterInput): string | null {
  const end = twoDecimals(input.seconds);
  if (input.startPicture && input.endPicture) {
    return `How the reference pictures align with the target video \u2014 Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the ${end}-second mark of the target video.`;
  }
  if (input.startPicture) return "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.";
  if (input.endPicture) return `How the reference pictures align with the target video \u2014 <Picture 1> (from [Shot 1]) aligns with the ${end}-second mark of the target video.`;
  return null;
}

/** Drops every description sentence that carries a negation. Dialogue is never passed through here. */
export function keptSentences(description: string): { sentences: string[]; dropped: number } {
  const all = description.trim().split(/(?<=[.!?])(?:\s+|$)/).map((s) => s.trim()).filter((s) => s !== "");
  const sentences = all.filter((s) => !NEGATION.test(s));
  return { sentences, dropped: all.length - sentences.length };
}

const cap = (s: string): string => s.length ? s[0]!.toLocaleUpperCase() + s.slice(1) : s;
function sentence(s: string): string {
  const value = cap(s.trim());
  return /(?:[.!?]|\u2026)["'\u201d\u2019)\]]*$/.test(value) ? value : `${value}.`;
}
function renderBrief(input: WriterInput, data: WriterData, lines: readonly WriterDialogue[], description: string): { pieces: string[]; droppedNegation: number; aspects: string[] } {
  const brief = input.brief!;
  const aspects = ["subject", "action", "setting", "light", "camera", "look", "mood"].filter((key) => key === "camera" ? brief.camera !== undefined : key === "mood" ? brief.mood_cues !== undefined : (brief as Record<string, unknown>)[key] !== undefined);
  const raw: Record<string, string[]> = {
    look: brief.look ? [brief.look] : [],
    scale: brief.camera?.framing ? [brief.camera.framing.toLowerCase().endsWith("shot") ? brief.camera.framing : (data.scaleTemplate ?? "A {framing} shot.").replace("{framing}", brief.camera.framing)] : [],
    subject: brief.subject || brief.action ? [brief.subject && brief.action ? `${brief.subject} ${brief.action.join(", then ")}` : brief.subject ?? brief.action!.join(", then ")] : description ? keptSentences(description).sentences : [],
    setting: brief.setting ? [(data.settingTemplate ?? "The scene takes place in {setting}.").replace("{setting}", brief.setting)] : [],
    light: brief.light ? [(data.lightTemplate ?? "{light}").replace("{light}", brief.light)] : [], mood: brief.mood_cues ?? [],
    camera: brief.camera?.move ? [brief.camera.move.toLowerCase().startsWith("the camera") ? brief.camera.move : (data.cameraTemplate ?? "The camera {move}.").replace("{move}", brief.camera.move)] : [],
    after: brief.camera?.after ? [brief.camera.after] : [], sound: input.sound?.trim() ? [input.sound] : [data.soundscape],
    dialogue: lines.map((line) => `${line.speaker} says ${data.delivery}, "${line.text}"${/[.!?\u2026]["'\u201d\u2019)\]]*$/.test(line.text) ? "" : "."}`),
  };
  const avoid: string[] = brief.avoid ?? [];
  let droppedNegation = 0;
  const filtered = (value: string): string | null => {
    const bits = value.trim().split(/(?<=[.!?])(?:\s+|$)/).map((s) => s.trim()).filter(Boolean);
    const kept: string[] = [];
    for (const bit of bits) {
      if (NEGATION.test(bit)) { droppedNegation++; continue; }
      if (avoid.some((term) => bit.toLocaleLowerCase().split(/\W+/).includes(term.toLocaleLowerCase()))) continue;
      const rendered = sentence(bit); if (rendered) kept.push(rendered);
    }
    return kept.length ? kept.join(" ") : null;
  };
  const pieces = input.look ? keptSentences(input.look).sentences : [];
  const subjectPresent = Boolean(brief.subject || brief.action);
  for (const section of data.order ?? [...SECTIONS]) {
    if (section === "dialogue") {
      for (const bit of raw.dialogue ?? []) pieces.push(bit);
      continue;
    }
    for (const bit of section === "subject" && !subjectPresent ? raw.subject! : raw[section] === undefined ? [] : raw[section]!) { const value = !subjectPresent && section === "subject" ? bit : filtered(bit); if (value) pieces.push(value); }
    if (section === "scale" && brief.camera?.angle) { const value = filtered(`The angle is ${brief.camera.angle}.`); if (value) pieces.push(value); }
  }
  return { pieces, droppedNegation, aspects };
}

export function writePrompt(input: WriterInput, data: WriterData): WrittenPrompt {
  const lines = (input.dialogue ?? []).filter((line) => line.text.trim() !== "");
  if (input.description.trim() === "" && lines.length === 0 && !input.brief?.subject && !input.brief?.action) throw new Error("A clip needs a description or a line of dialogue.");
  const { sentences, dropped } = keptSentences(input.description);
  // The look paragraph is filtered by the same rule, deterministically, so it stays byte-identical from shot to shot.
  const lookParts = input.look !== undefined && input.look !== "" ? keptSentences(input.look) : null;
  const look = lookParts !== null && lookParts.sentences.length > 0 ? lookParts.sentences.join(" ") : null;
  if (sentences.length === 0 && lines.length === 0 && look === null) {
    throw new Error("Every sentence of the description was a negation and was removed. Describe what the clip shows in positive words and try again.");
  }

  // The request's sound sentence takes the place of the pack's fixed line; negations are dropped like everywhere else.
  const soundParts = input.sound !== undefined && input.sound.trim() !== "" ? keptSentences(input.sound) : null;
  const soundscape = soundParts !== null && soundParts.sentences.length > 0 ? soundParts.sentences.join(" ") : data.soundscape;

  const ids = new Map<string, string>();
  const speakerId = (name: string): string => {
    let id = ids.get(name);
    if (id === undefined) { id = `S${ids.size + 1}`; ids.set(name, id); }
    return id;
  };
  const hints = new Set<string>();
  const droppedTotal = dropped + (lookParts?.dropped ?? 0);
  if (droppedTotal > 0) hints.add(`negation_removed:${droppedTotal}`);

  if ((soundParts?.dropped ?? 0) > 0) hints.add(`sound_negation_removed:${soundParts!.dropped}`);
  if (input.brief && data.writer === "ltx-paragraph") {
    hints.add("brief_version:1");
    const rendered = renderBrief(input, data, lines, input.brief.subject || input.brief.action ? "" : input.description);
    if (rendered.aspects.length) hints.add(`brief_aspects:${rendered.aspects.join(",")}`);
    if (rendered.droppedNegation) hints.add(`negation_removed:${rendered.droppedNegation}`);
    if (input.brief.avoid?.length) hints.add(`avoid_noted:${input.brief.avoid.length}`);
    if (data.writer === "ltx-paragraph") {
      if (rendered.pieces.length === 0 && lines.length === 0) throw new Error("Every sentence of the description was a negation and was removed. Describe what the clip shows in positive words and try again.");
      return { text: rendered.pieces.join(" "), writer: { id: data.writer, version: PROMPT_WRITER_VERSIONS[data.writer] }, hints: [...hints].sort() };
    }
  }

  const head: string[] = [...(look !== null ? [look] : []), ...sentences];
  let text: string;
  if (data.writer === "h3-sectioned") {
    const pieces = [...head];
    if (lines.length > 0) {
      pieces.push(data.leadIn);
      lines.forEach((line, index) => {
        const phrase = `the speaker ${line.speaker} (${speakerId(line.speaker)})`;
        const spoken = `${phrase}, in ${data.delivery}, says: <d>[${line.language?.trim() || "English"}] ${line.text}</d>`;
        pieces.push(index === 0 ? `T${spoken.slice(1)}` : `Then ${spoken}`);
      });
      if (input.startPicture) hints.add("start_picture_mouth_closed_advised");
    }
    const instruction = instructionLine(input);
    text = [
      ...(instruction !== null ? [instruction] : []),
      `integrated_multimodal_description: ${["[Shot 1]", ...pieces].join(" ")}`,
      `overall_soundscape: ${soundscape}`,
      "non_diegetic_music: N/A",
    ].join("\n\n");
  } else {
    const pieces = [...head];
    for (const line of lines) {
      speakerId(line.speaker);
      const closing = /[.!?\u2026]["'\u201d\u2019)\]]*$/.test(line.text) ? "" : ".";
      pieces.push(`${line.speaker} says ${data.delivery}, "${line.text}"${closing}`);
    }
    pieces.push(soundscape);
    text = pieces.join(" ");
  }
  return { text, writer: { id: data.writer, version: PROMPT_WRITER_VERSIONS[data.writer] }, hints: [...hints].sort() };
}
