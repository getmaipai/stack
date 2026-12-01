import { afterEach, beforeEach, expect, test } from "bun:test";
import { planMake } from "@/lib/makePlan";
import { takeResult } from "@/imagetools/imageTools";
import golden from "./fixtures/sheet-panels-golden.json";
import { PART_DEFS } from "@/lib/partDefs";
import { PICTURE_UNREADABLE_LINE, WIRED_JOBS, type FormForward, type PictureBytes } from "@/lib/makeDispatch";
import { CONTACT_SHEET_MAX_TILES, characterPanelPrompts, panelReferences, readPiece, dispatchCharacterSheet, dispatchContactSheet } from "@/lib/makeDispatchSheets";
import { __setSheetPauseForTests, getSheetJob } from "@/lib/sheetJobs";
import { keepResult } from "@/imagetools/imageTools";
import { __resetPartChoicesForTests } from "@/lib/partChoices";
import type { StackPartView } from "@maipai/spec/stack/ts/stack-part-view.js";
import type { StackMakeRequest } from "@maipai/spec/stack/ts/stack-make.js";

beforeEach(() => __resetPartChoicesForTests());
afterEach(() => __resetPartChoicesForTests());

const ready = (id: string): StackPartView => { const d = PART_DEFS.find((p) => p.id === id)!; return { id, kind: d.kind, category: d.category, priority: d.priority, label: d.label, description: "", enabled: true, state: "ready", size_bytes: 1, download_bytes: 1, percent: null, fits: { standard: true, boost: true, max: true, reason: null }, can_install: false, install_block: null, can_uninstall: true, uninstall_block: null, licence_needed: false, required_by: [], update: { available: false, version: null } } as StackPartView; };
type Character = Extract<StackMakeRequest, { job: "character_sheet" }>;
type Contact = Extract<StackMakeRequest, { job: "contact_sheet" }>;
const character = (over: Partial<Character> = {}): Character => ({ job: "character_sheet", audience: "adult", references: ["data:image/png;base64,AAAA"], kind: "person", level: "standard", ...over });
const contact = (over: Partial<Contact> = {}): Contact => ({ job: "contact_sheet", audience: "adult", references: ["data:image/png;base64,AAAA"], count: 3, level: "standard", ...over });
const parts = [ready("flux3-image-klein"), ready("minimax-h3-image")];
const plan = (req: StackMakeRequest) => { const p = planMake(req, parts); if (!p.ok) throw new Error("not planned"); return p; };
const read: PictureBytes = async (r) => (r.includes("BAD") ? null : { bytes: new Uint8Array([1, 2, 3]), type: "image/png" });

function fakeForward() {
  const calls: Array<{ instruction: string; references: number }> = [];
  const forward: FormForward = async (_path, form) => {
    calls.push({ instruction: String(form.get("instruction")), references: [...form.keys()].filter((k) => /^reference\d*$/.test(k)).length });
    return { status: 200, json: { job: `e${calls.length}`, data: [{}] } };
  };
  return { calls, forward };
}

test("both jobs are wired through the door", () => { expect(WIRED_JOBS.has("character_sheet") && WIRED_JOBS.has("contact_sheet")).toBe(true); });

test("a person's character sheet makes every panel in order, one edit each", async () => {
  const { calls, forward } = fakeForward();
  const result = await dispatchCharacterSheet(character({ description: "a tall woman in a green coat" }), plan(character({ part: "flux3-image-klein" })), read, forward);
  const expected = characterPanelPrompts("person", "a tall woman in a green coat", plan(character({ part: "flux3-image-klein" })).serving.job.sheet_angles as Record<string, string[]>);
  expect(result.status).toBe(200);
  expect(calls.length).toBe(expected.length);
  const body = result.body as { job: string; state: string; panels: string[]; id: string };
  expect(body).toMatchObject({ job: "character_sheet", state: "done", percent: 100 });
  expect(body.panels).toEqual(expected.map((_, i) => `/v1/images/edits/e${i + 1}`));
  expect(calls[0]!.instruction).toContain("from the front");
  expect(calls[1]!.instruction).toContain("from the side");
  expect(calls[2]!.instruction).toContain("from the back");
  expect(calls[0]!.instruction).toContain("a tall woman in a green coat");
  expect(calls[0]!.instruction).toContain("Keep the exact same subject");
});

test("the other kinds make their own panel sets, front then side then back first", () => {
  for (const kind of ["person", "pet", "object"] as const) {
    const angles = plan(character({ part: "flux3-image-klein" })).serving.job.sheet_angles as Record<string, string[]>;
    const prompts = characterPanelPrompts(kind, undefined, angles);
    expect(prompts.length).toBeGreaterThanOrEqual(6);
    expect(prompts[0]).toContain("front");
    expect(prompts[1]).toContain("side");
    expect(prompts[2]).toMatch(/back|behind/);
  }
});

test("pack angles match the character panel prompt golden with and without a description", () => {
  const p = plan(character({ part: "flux3-image-klein" }));
  const angles = p.serving.job.sheet_angles as Record<string, string[]>;
  for (const kind of ["person", "pet", "object"] as const) {
    expect(characterPanelPrompts(kind, "GOLDEN DESCRIPTION", angles)).toEqual((golden as any)[kind].with_description);
    expect(characterPanelPrompts(kind, undefined, angles)).toEqual((golden as any)[kind].without_description);
  }
  expect(characterPanelPrompts("place", undefined, angles)).toHaveLength(6);
});

test("a pack without place angles refuses plainly", async () => {
  const req = character({ kind: "place" as never, part: "flux3-image-klein" });
  const p = plan(req);
  const planWithoutPlace = { ...p, serving: { ...p.serving, job: { ...p.serving.job, sheet_angles: { person: ["front"] } } } } as never;
  expect(await dispatchCharacterSheet(req, planWithoutPlace, read, fakeForward().forward)).toMatchObject({ status: 422, body: { code: "input_not_supported", line: expect.any(String) } });
});

test("compose true stores one composed file in the image result store", async () => {
  const req = character({ compose: true, kind: "place", part: "flux3-image-klein" }); const p = plan(req); const { forward } = fakeForward();
  const result = await dispatchCharacterSheet(req, p, read, forward, async ({ panels }) => {
    expect(panels).toHaveLength(6);
    return { png: new Uint8Array([137, 80, 78, 71]), panels: [] };
  });
  const composed = (result.body as { composed: string }).composed;
  const match = composed.match(/^\/v1\/images\/edits\/([\w-]+)$/)!;
  expect(takeResult(match[1]!)).not.toBeNull();
  expect(takeResult(match[1]!)?.png).toEqual(new Uint8Array([137, 80, 78, 71]));
});

test("compose true refuses when the serving pack has no layout", async () => {
  const req = character({ compose: true, part: "flux3-image-klein" }); const p = plan(req);
  const absent = { ...p, serving: { ...p.serving, job: { ...p.serving.job, sheet_layout: undefined } } } as never;
  expect(await dispatchCharacterSheet(req, absent, read, fakeForward().forward)).toMatchObject({ status: 409, body: { line: expect.stringContaining("composed sheet") } });
});

test("extra references ride along; the first is the picture to change", async () => {
  const { calls, forward } = fakeForward();
  const refs = ["data:image/png;base64,AAAA", "data:image/png;base64,BBBB", "data:image/png;base64,CCCC"];
  const req = character({ kind: "person", references: refs });
  await dispatchCharacterSheet(req, plan(req), read, forward);
  expect(calls.every((c) => c.references === 2)).toBe(true);
});

test("a place or object panel is drawn from two of the supplied pictures, going round, so no edit carries more", () => {
  const refs = ["a", "b", "c", "d"];
  expect(panelReferences("place", refs, 0)).toEqual(["a", "b"]);
  expect(panelReferences("place", refs, 3)).toEqual(["d", "a"]);
  expect(panelReferences("object", ["a", "b"], 1)).toEqual(["a", "b"]);
  expect(panelReferences("person", refs, 2)).toEqual(refs);
});

test("each reference is read once, however many panels are made", async () => {
  const reads: string[] = [];
  const counting: PictureBytes = async (r) => { reads.push(r); return read(r); };
  const { forward } = fakeForward();
  await dispatchCharacterSheet(character(), plan(character({ part: "flux3-image-klein" })), counting, forward);
  expect(reads.length).toBe(1);
});

test("too many references is refused with the spec's too_many_references and its limit", () => {
  const refs = Array.from({ length: 40 }, (_, i) => `data:image/png;base64,R${i}`);
  const p = planMake(character({ references: refs }), parts);
  expect(p.ok).toBe(false);
  expect(p).toMatchObject({ refusal: { code: "too_many_references", limit: expect.any(Number) } });
  const q = planMake(contact({ references: refs }), parts);
  expect(q).toMatchObject({ refusal: { code: "too_many_references" } });
});

test("an unreadable reference is refused with a plain line before any panel is made", async () => {
  const { calls, forward } = fakeForward();
  for (const run of [() => dispatchCharacterSheet(character({ references: ["data:image/png;base64,AAAA", "BAD"] }), plan(character({ part: "flux3-image-klein" })), read, forward), () => dispatchContactSheet(contact({ references: ["BAD"] }), plan(contact()), read, forward)]) {
    const result = await run();
    expect(result).toEqual({ status: 409, body: { code: "not_available", line: PICTURE_UNREADABLE_LINE } });
  }
  expect(calls.length).toBe(0);
});

test("a contact sheet returns the asked number of tiles in order", async () => {
  const { calls, forward } = fakeForward();
  const result = await dispatchContactSheet(contact({ count: 4 }), plan(contact()), read, forward);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ job: "contact_sheet", state: "done", tiles: ["/v1/images/edits/e1", "/v1/images/edits/e2", "/v1/images/edits/e3", "/v1/images/edits/e4"] });
  expect(calls.length).toBe(4);
  expect(new Set(calls.map((c) => c.instruction)).size).toBe(4);
});

test("a contact sheet over the tile cap is refused with a plain line and makes nothing", async () => {
  const { calls, forward } = fakeForward();
  const result = await dispatchContactSheet(contact({ count: CONTACT_SHEET_MAX_TILES + 1 }), plan(contact()), read, forward);
  expect(result.status).toBe(409);
  expect((result.body as { line: string }).line).toContain(String(CONTACT_SHEET_MAX_TILES));
  expect(calls.length).toBe(0);
});

test("a refusal from the edit path ends the sheet and passes through", async () => {
  const forward: FormForward = async () => ({ status: 503, json: { error: "not installed", code: "not_installed" } });
  expect(await dispatchCharacterSheet(character(), plan(character({ part: "flux3-image-klein" })), read, forward)).toEqual({ status: 503, body: { error: "not installed", code: "not_installed" } });
});

test("a panel still running comes back as running with the panels made so far", async () => {
  let n = 0;
  const forward: FormForward = async () => { n += 1; return n < 3 ? { status: 200, json: { job: `e${n}`, data: [{}] } } : { status: 202, json: { job: "slow" } }; };
  const result = await dispatchCharacterSheet(character(), plan(character({ part: "flux3-image-klein" })), read, forward);
  expect(result.status).toBe(202);
  expect(result.body).toMatchObject({ job: "character_sheet", state: "running", id: "slow", panels: ["/v1/images/edits/e1", "/v1/images/edits/e2"] });
});

test("a minor's sheet names no model in a refusal or a missing-model answer", async () => {
  const labels = parts.map((p) => p.label);
  const minor = character({ audience: "minor", part: "flux3-image-klein" });
  const none = planMake(minor, []);
  const lines = [JSON.stringify(none), JSON.stringify(planMake({ ...minor, part: "minimax-h3-image" }, [parts[0]!].map((p) => ({ ...p, enabled: false })))), JSON.stringify(await dispatchContactSheet(contact({ audience: "minor", count: 99 }), plan(contact({ audience: "minor" })), read, fakeForward().forward)), JSON.stringify(await dispatchCharacterSheet(character({ audience: "minor", references: ["BAD"] }), plan(character({ audience: "minor" })), read, fakeForward().forward))];
  for (const line of lines) for (const label of labels) expect(line).not.toContain(label);
  expect(planMake(minor, [])).toMatchObject({ ok: false });
});

test("wait 0 answers 202 with a sheet id at once, makes the panels in the background with a long panel wait, and the poll ends done with the composed file", async () => {
  const req = character({ compose: true, kind: "place", part: "flux3-image-klein", wait: 0 }); const p = plan(req);
  const waits: string[] = [];
  const forward: FormForward = async (_path, form) => { waits.push(String(form.get("timeout_ms"))); return { status: 200, json: { job: `e${waits.length}`, data: [{}] } }; };
  const first = await dispatchCharacterSheet(req, p, read, forward, async () => ({ png: new Uint8Array([137, 80, 78, 71]), panels: [] }));
  const id = (first.body as { id: string }).id;
  expect(first.status).toBe(202);
  expect(id.startsWith("sheet-")).toBe(true);
  for (let i = 0; i < 100 && getSheetJob(id)?.state !== "done"; i++) await new Promise((r) => setTimeout(r, 10));
  const done = getSheetJob(id) as { state: string; id: string; composed?: string; panels: string[] };
  expect(done.state).toBe("done");
  expect(done.id).toBe(id);
  expect(done.panels).toHaveLength(6);
  expect(done.composed).toMatch(/^\/v1\/images\/edits\//);
  expect(new Set(waits).size).toBe(1);
  expect(Number(waits[0])).toBeGreaterThan(120_000);
});

test("a background sheet whose panel is refused ends failed with the plain line", async () => {
  const req = character({ kind: "place", part: "flux3-image-klein", wait: 0 }); const p = plan(req);
  const forward: FormForward = async () => ({ status: 409, json: { code: "not_available", line: "That picture is not allowed." } });
  const first = await dispatchCharacterSheet(req, p, read, forward);
  const id = (first.body as { id: string }).id;
  for (let i = 0; i < 100 && getSheetJob(id)?.state !== "failed"; i++) await new Promise((r) => setTimeout(r, 10));
  expect(getSheetJob(id)).toMatchObject({ state: "failed" });
});

test("a background sheet asks again for a panel the computer was too busy for, then finishes", async () => {
  __setSheetPauseForTests(1);
  try {
    const req = character({ kind: "place", part: "flux3-image-klein", wait: 0 }); const p = plan(req);
    let calls = 0;
    const forward: FormForward = async () => { calls += 1; return calls === 1 ? { status: 409, json: { code: "not_available", line: "Stopped: this computer got too busy. It can start again in a little while." } } : { status: 200, json: { job: `e${calls}`, data: [{}] } }; };
    const first = await dispatchCharacterSheet(req, p, read, forward);
    const id = (first.body as { id: string }).id;
    for (let i = 0; i < 300 && getSheetJob(id)?.state !== "done"; i++) await new Promise((r) => setTimeout(r, 10));
    expect(getSheetJob(id)?.state).toBe("done");
    expect(calls).toBe(7); // one retried panel plus six panels
  } finally { __setSheetPauseForTests(null); }
});

test("a finished panel is read from the Stack's result store, not over HTTP (which needs Home's token)", async () => {
  keepResult("panel-1", { png: new Uint8Array([137, 80, 78, 71]), width: 1, height: 1, engine: "stack", model: "m", ms: 0, operation: "edit" } as never);
  const httpOnlyFails: PictureBytes = async () => null;
  expect(await readPiece("/v1/images/edits/panel-1", httpOnlyFails)).toMatchObject({ type: "image/png" });
  expect(await readPiece("/v1/images/edits/gone", httpOnlyFails)).toBeNull();
});

test("a composed sheet is built from the pictures the edits answered with, which are kept nowhere else", async () => {
  const req = character({ compose: true, kind: "place", part: "flux3-image-klein" }); const p = plan(req);
  const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]).toString("base64");
  let n = 0;
  const forward: FormForward = async () => { n += 1; return { status: 200, json: { job: `gen${n}`, data: [{ b64_json: bytes }] } }; };
  const noHttp: PictureBytes = async (r) => (r.startsWith("data:") ? { bytes: new Uint8Array([1, 2, 3]), type: "image/png" } : null);
  const seen: number[] = [];
  const result = await dispatchCharacterSheet(req, p, noHttp, forward, async ({ panels }) => { for (const panel of panels) seen.push(panel.image.length); return { png: new Uint8Array([137, 80, 78, 71]), panels: [] }; });
  expect(result.status).toBe(200);
  expect(seen).toEqual([7, 7, 7, 7, 7, 7]);
});
