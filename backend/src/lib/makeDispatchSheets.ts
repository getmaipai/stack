// SHEET-01, the sheet family: character_sheet and contact_sheet. Each panel or tile is one run of the picture-edit path (dispatchPictureEdit in
// makeDispatch.ts), the first reference being the picture to change and the rest riding along as references, with the serving pack's recipe
// for the job wrapped around a per-panel instruction. Panels are made one after another so the order in the answer is the order made and only
// one picture is ever in the engine at a time. Nothing here names a model: the pack's recipe and limits do that work.
import type { StackMakeRequest, StackMakeResult } from "@maipai/spec/stack/ts/stack-make.js";
import type { MakePlan } from "@/lib/makePlan";
import { dispatchPictureEdit, PICTURE_UNREADABLE_LINE, type FormForward, type PictureBytes } from "@/lib/makeDispatch";
import { composeSheet, type SheetRole } from "@/media/sheetCompose";
import { randomUUID } from "node:crypto";
import { keepResult, takeResult } from "@/imagetools/imageTools";
import { startSheetJob, type SheetRun } from "@/lib/sheetJobs";

type Planned = Extract<MakePlan, { ok: true }>;
type CharacterRequest = Extract<StackMakeRequest, { job: "character_sheet" }>;
type ContactRequest = Extract<StackMakeRequest, { job: "contact_sheet" }>;
type Kind = CharacterRequest["kind"];

/** A contact sheet is one engine run per tile, each taking about a minute, so the count is capped. */
export const CONTACT_SHEET_MAX_TILES = 12;
export const CONTACT_SHEET_TOO_MANY_LINE = `A contact sheet holds up to ${CONTACT_SHEET_MAX_TILES} tiles. Ask for fewer, or make a second sheet.`;

/** The view each contact sheet tile asks for, cycled when a sheet has more tiles than views. */
const TILE_VIEWS: readonly string[] = [
  "a wide shot showing the whole subject with room around it",
  "a close up of the face or the most important part",
  "a view from slightly above",
  "a view from slightly below, looking up",
  "a view from the left side",
  "a view from the right side",
  "a three quarter view from the front left",
  "a three quarter view from the front right",
  "a view from behind",
  "a medium shot from the waist or middle up",
  "a candid moment, looking away from the viewer",
  "a view from far away, small in the frame",
];

/** A finished panel, straight from the Stack's own result store (`/v1/images/edits/<id>`): reading it back over HTTP needs Home's token and failed as "unreadable", so no sheet could be composed. Any other reference is read as before. */
export async function readPiece(file: string, read: PictureBytes): Promise<{ bytes: Uint8Array; type: string } | null> {
  const id = /^\/v1\/images\/edits\/([\w-]+)$/.exec(file)?.[1];
  const kept = id ? takeResult(id) : null;
  if (kept) return { bytes: kept.png, type: "image/png" };
  return read(file);
}
/** A background sheet is patient: the picture engine is often away for a while (a coding session holds the machine, the computer is busy), so a panel is asked for again once a minute for up to 45 minutes before the sheet gives up. */
const PANEL_TRIES_BACKGROUND = 45;
/** Every picture an edit carries slows it (four references run past the engine's four minute limit), so a place or object panel is drawn from two of the supplied pictures: the one for this panel and the next, going round, so every supplied picture is used. A person or an animal keeps the first picture as the identity and every other one as a reference. */
export function panelReferences(kind: Kind | undefined, references: readonly string[], index: number): string[] {
  if ((kind !== "place" && kind !== "object") || references.length <= 2) return [...references];
  const first = references[index % references.length]!;
  const second = references[(index + 1) % references.length]!;
  return [first, second];
}
const PANEL_RETRY_PAUSE_MS = 60_000;
/** A panel failure worth asking again for: the computer was too busy or the engine could not take it now. A refusal of the picture itself (a plain `not_available` line about the content or inputs) is final. */
export function panelWorthRetrying(made: { status: number; body: unknown }): boolean {
  if (made.status >= 500) return true;
  const text = JSON.stringify(made.body ?? "").toLowerCase();
  return /too busy|busy|start again|try again|too long|timeout|mode_change|cancel|unavailable|not ready|coding|resting|waiting/.test(text);
}

const SUBJECT_WORDS: Readonly<Record<Kind, string>> = { person: "person", pet: "animal", object: "object", place: "place" };

const refused = (line: string) => ({ status: 409, body: { code: "not_available", line } });
const UNREADABLE = refused(PICTURE_UNREADABLE_LINE);

/** Read every reference once up front, so a bad one is refused before any panel is made and none is read twice. */
async function readAll(references: readonly string[], read: PictureBytes): Promise<{ found: Map<string, { bytes: Uint8Array; type: string }> } | null> {
  const found = new Map<string, { bytes: Uint8Array; type: string }>();
  for (const reference of references) {
    const got = await read(reference);
    if (!got) return null;
    found.set(reference, got);
  }
  return { found };
}

export function characterPanelPrompts(kind: Kind, description?: string, angles?: Readonly<Record<string, readonly string[] | undefined>>): string[] {
  const subject = description?.trim();
  const views = angles?.[kind] ?? [];
  return views.map((view) => (subject ? `${view}. The ${SUBJECT_WORDS[kind]} is: ${subject}` : view));
}

export function contactTilePrompts(count: number, description?: string): string[] {
  const subject = description?.trim();
  return Array.from({ length: count }, (_, i) => {
    const view = TILE_VIEWS[i % TILE_VIEWS.length]!;
    return subject ? `Make a new picture of the same subject as ${view}. The subject is: ${subject}` : `Make a new picture of the same subject as ${view}`;
  });
}

/** Run the edit path once per prompt, in order. A refusal from the edit path ends the sheet and is passed through; a panel still running ends it as running. */
async function makePieces(job: "character_sheet" | "contact_sheet", request: { audience: CharacterRequest["audience"]; level: CharacterRequest["level"]; references: string[]; kind?: Kind }, prompts: string[], plan: Planned, read: PictureBytes, forward: FormForward, compose = false, makeSheet: typeof composeSheet = composeSheet, run?: SheetRun): Promise<{ status: number; body: unknown }> {
  const bytes = await readAll(request.references, read);
  if (!bytes) return UNREADABLE;
  const cached: PictureBytes = async (reference) => bytes.found.get(reference) ?? null;
  const refs = request.references;
  const pieces: string[] = [];
  const notes: string[] = [];
  const held = new Map<string, { bytes: Uint8Array; type: string }>();
  let lastId = "";
  // A background sheet waits as long as each panel needs (the shared GPU may be busy). A kept panel expires after a few minutes, so each is read the moment it is made.
  // The edit answers with the finished picture inside its reply (`data[0].b64_json`) and keeps it nowhere else a later read can find (the generative edit has no result in the store), so each panel's bytes are taken from the reply the moment it arrives.
  const send: FormForward = async (path, form) => {
    if (run) form.set("timeout_ms", String(run.panelWaitMs));
    const sent = await forward(path, form);
    const reply = sent.json as { job?: string; data?: Array<{ b64_json?: string }> } | null;
    const b64 = reply?.data?.[0]?.b64_json;
    if (typeof reply?.job === "string" && typeof b64 === "string") held.set(`/v1/images/edits/${reply.job}`, { bytes: new Uint8Array(Buffer.from(b64, "base64")), type: "image/png" });
    return sent;
  };
  for (const [index, description] of prompts.entries()) {
    const [main, ...rest] = panelReferences(request.kind, refs, index);
    let made = await dispatchPictureEdit({ job: "picture_edit", audience: request.audience, picture: main!, description, level: request.level, ...(rest.length ? { references: rest } : {}) }, plan, cached, send);
    // A background sheet outlasts a busy computer: a panel the Stack stopped because the machine got too busy is asked for again after a pause (three tries), not the whole sheet lost.
    for (let attempt = 1; run && attempt < PANEL_TRIES_BACKGROUND && made.status !== 200 && made.status !== 202 && panelWorthRetrying(made); attempt++) {
      await run.pause(PANEL_RETRY_PAUSE_MS);
      made = await dispatchPictureEdit({ job: "picture_edit", audience: request.audience, picture: main!, description, level: request.level, ...(rest.length ? { references: rest } : {}) }, plan, cached, send);
    }
    if (made.status !== 200 && made.status !== 202) return made;
    const piece = made.body as { id: string; state: string; files: string[]; made_with: { notes: string[] } | null };
    lastId = piece.id || lastId;
    notes.push(...(piece.made_with?.notes ?? []));
    const file = piece.files[0];
    if (made.status === 202 || piece.state !== "done" || !file) {
      const total = prompts.length;
      return { status: 202, body: sheetResult(job, piece.id || lastId, "running", Math.floor((index * 100) / total), `Making ${job === "character_sheet" ? "panel" : "tile"} ${index + 1} of ${total}`, pieces, plan, notes) };
    }
    pieces.push(file);
    if (run) {
      const got = held.get(file) ?? await readPiece(file, read);
      if (got) held.set(file, got);
      run.progress(sheetResult(job, run.id, "running", Math.floor(((index + 1) * 90) / prompts.length), `Made ${job === "character_sheet" ? "panel" : "tile"} ${index + 1} of ${prompts.length}`, pieces, plan, notes));
    }
  }
  let composed: string | undefined;
  if (job === "character_sheet" && compose) {
    const layout = plan.serving.job.sheet_layout;
    if (!layout) return refused("A composed sheet is not available with this picture model.");
    try {
      const panels = await Promise.all(pieces.map(async (file, index) => {
        const got = held.get(file) ?? await readPiece(file, read);
        if (!got) throw new Error("unreadable");
        // Place-sheet panels are views of the one place, so lay them out as a grid; max_places limits attached places in reference clips.
        return { role: (request.kind === "place" || request.kind === "object" ? "object" : "identity") as SheetRole, label: prompts[index]!, image: got.bytes };
      }));
      const made = await makeSheet({ panels, layout });
      const id = randomUUID();
      keepResult(id, { png: made.png, width: layout.width, height: layout.height, engine: "stack", model: plan.serving.part.id, ms: 0, operation: "resize" });
      if (!takeResult(id)) throw new Error("The composed image result could not be read.");
      composed = `/v1/images/edits/${id}`;
    } catch (error) {
      // The cause goes to the Stack log (no picture content in it) so a failed compose can be diagnosed; the person gets one plain line.
      console.error("[sheet] compose failed:", error instanceof Error ? error.message.slice(0, 1200) : String(error));
      return refused("The composed sheet could not be made. Try again, or use fewer pictures.");
    }
  }
  return { status: 200, body: { ...sheetResult(job, run?.id ?? lastId, "done", 100, "Done", pieces, plan, notes), ...(composed ? { composed } : {}) } };
}

function sheetResult(job: "character_sheet" | "contact_sheet", id: string, state: "queued" | "done" | "running", percent: number, status: string, pieces: string[], plan: Planned, notes: string[]): StackMakeResult {
  const base = {
    id, state, percent, status, files: pieces, poster: pieces[0] ?? null,
    made_with: { part: plan.serving.part.id, label: plan.serving.part.label, pack_version: plan.serving.pack.pack.version, shape: null, seconds: null, sound: false, notes: [...new Set(notes)] },
  };
  return job === "character_sheet" ? { ...base, job, panels: pieces } : { ...base, job, tiles: pieces };
}

export async function dispatchCharacterSheet(request: CharacterRequest, plan: Planned, read: PictureBytes, forward: FormForward, makeSheet: typeof composeSheet = composeSheet): Promise<{ status: number; body: unknown }> {
  if (request.compose && !plan.serving.job.sheet_layout) return refused("A composed sheet is not available with this picture model.");
  const angles = plan.serving.job.sheet_angles as Readonly<Record<string, readonly string[] | undefined>> | undefined;
  if (!angles?.[request.kind]) return { status: 422, body: { code: "input_not_supported", line: request.kind === "place" ? "A place sheet is not available with this picture model." : "A sheet is not available with this picture model." } };
  const prompts = characterPanelPrompts(request.kind, request.description, angles);
  if (request.wait === 0) return startSheet("character_sheet", plan, prompts.length, (run) => makePieces("character_sheet", request, prompts, plan, read, forward, request.compose === true, makeSheet, run));
  return makePieces("character_sheet", request, prompts, plan, read, forward, request.compose === true, makeSheet);
}

export async function dispatchContactSheet(request: ContactRequest, plan: Planned, read: PictureBytes, forward: FormForward): Promise<{ status: number; body: unknown }> {
  if (request.count > CONTACT_SHEET_MAX_TILES) return refused(CONTACT_SHEET_TOO_MANY_LINE);
  const prompts = contactTilePrompts(request.count, request.description);
  if (request.wait === 0) return startSheet("contact_sheet", plan, prompts.length, (run) => makePieces("contact_sheet", request, prompts, plan, read, forward, false, composeSheet, run));
  return makePieces("contact_sheet", request, prompts, plan, read, forward);
}

/** SHEET-ASYNC-01: `wait` 0 answers 202 with a sheet job id at once; the panels are made in the background and the caller polls GET /stack/v1/jobs/make/{id} until `done` (then `composed`) or `failed`. */
function startSheet(job: "character_sheet" | "contact_sheet", plan: Planned, count: number, runner: (run: SheetRun) => Promise<{ status: number; body: unknown }>): { status: number; body: unknown } {
  const id = startSheetJob(
    (id) => sheetResult(job, id, "queued", 0, `Making ${count} ${job === "character_sheet" ? "panels" : "tiles"}`, [], plan, []),
    async (run) => {
      const end = await runner(run);
      if (end.status === 200) return end.body as StackMakeResult;
      const line = (end.body as { line?: string } | null)?.line;
      console.error("[sheet] background sheet failed:", end.status, JSON.stringify(end.body ?? "").slice(0, 600));
      return { ...sheetResult(job, run.id, "running", 0, line || "The sheet could not be finished. Try again.", [], plan, []), state: "failed" } as StackMakeResult;
    },
  );
  return { status: 202, body: sheetResult(job, id, "queued", 0, `Making ${count} ${job === "character_sheet" ? "panels" : "tiles"}`, [], plan, []) };
}
