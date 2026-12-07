// Browser guard tests: secret fields go to a person, confirm "mutating" holds anything that is not a plain link click or plain typing, and the time/action budgets refuse further acts.
import { expect, test } from "bun:test";
import { BrowserError, type ElementInfo, type PageLike, type PointerInput, type KeyInput, BrowserSessions } from "@/lib/browserSessions";

const info = (over: Partial<ElementInfo>): ElementInfo => ({ tag: "input", type: "text", autocomplete: null, inputmode: null, href: false, form: null, ...over });

/** A stand-in page: records calls, answers describe() from a map keyed by ref, and offers the refs given in snapshotText. */
function fakePage(opts: { refs?: string[]; elements?: Record<string, ElementInfo> } = {}): PageLike & { calls: string[] } {
  const calls: string[] = [];
  const text = (opts.refs ?? []).map((ref) => `- node [ref=${ref}]`).join("\n");
  const page = {
    calls,
    goto: async () => ({ status: 200, url: "https://example.com/" }),
    url: () => "https://example.com/",
    title: async () => "Example",
    snapshotText: async () => text,
    innerText: async () => "Example page",
    screenshotPng: async () => new Uint8Array(),
    click: async (ref: string) => { calls.push(`click:${ref}`); },
    type: async (ref: string, t: string, submit: boolean) => { calls.push(`type:${ref}:${t}:${submit}`); },
    select: async (ref: string) => { calls.push(`select:${ref}`); },
    press: async (key: string) => { calls.push(`press:${key}`); },
    scroll: async (dy: number) => { calls.push(`scroll:${dy}`); },
    close: async () => { calls.push("close"); },
    pointer: async (_event: PointerInput) => {},
    key: async (_event: KeyInput) => {},
    hasSelector: async () => false,
    describe: async (ref: string) => opts.elements?.[ref] ?? null,
  };
  return page;
}

async function sessionsWith(elements: Record<string, ElementInfo>, refs: string[], addOpts: Parameters<BrowserSessions["add"]>[2], clock: { now: number }): Promise<{ sessions: BrowserSessions; page: PageLike & { calls: string[] } }> {
  const page = fakePage({ refs, elements });
  const sessions = new BrowserSessions(() => clock.now, async () => {});
  sessions.add("t1", page, { confirm: "mutating", ...addOpts });
  await sessions.snapshot("t1");
  return { sessions, page };
}

const clockOf = (start = 1_000_000): { now: number } => ({ now: start });

test("typing into a password field hands over to a person and never types", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ type: "password" }) }, ["e1"], {}, clockOf());
  const error = await sessions.act("t1", { action: "type", ref: "e1", text: "hunter2" }).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(BrowserError);
  expect((error as BrowserError).code).toBe("needs_person");
  expect(page.calls.some((call) => call.startsWith("type:"))).toBe(false);
  expect(sessions.view("t1").controller).toBe("person");
});

test("a one-time-code field needs a person", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ autocomplete: "one-time-code" }) }, ["e1"], {}, clockOf());
  const error = await sessions.act("t1", { action: "type", ref: "e1", text: "482913" }).then(() => null, (e: unknown) => e);
  expect((error as BrowserError).code).toBe("needs_person");
  expect(page.calls.some((call) => call.startsWith("type:"))).toBe(false);
});

test("a card number field needs a person", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ autocomplete: "cc-number" }) }, ["e1"], {}, clockOf());
  const error = await sessions.act("t1", { action: "type", ref: "e1", text: "4111111111111111" }).then(() => null, (e: unknown) => e);
  expect((error as BrowserError).code).toBe("needs_person");
  expect(page.calls.some((call) => call.startsWith("type:"))).toBe(false);
});

test("a click on a button in a POST form is held, not performed", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ tag: "button", type: "submit", form: { method: "post" } }) }, ["e1"], {}, clockOf());
  expect(await sessions.act("t1", { action: "click", ref: "e1" })).toEqual({ needs_approval: true });
  expect(page.calls.some((call) => call.startsWith("click:"))).toBe(false);
});

test("a click on a plain terms checkbox is held", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ type: "checkbox" }) }, ["e1"], {}, clockOf());
  expect(await sessions.act("t1", { action: "click", ref: "e1" })).toEqual({ needs_approval: true });
  expect(page.calls.some((call) => call.startsWith("click:"))).toBe(false);
});

test("typing with submit in a POST form is held even in a plain text field", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ type: "text", form: { method: "post" } }) }, ["e1"], {}, clockOf());
  expect(await sessions.act("t1", { action: "type", ref: "e1", text: "query", submit: true })).toEqual({ needs_approval: true });
  expect(page.calls.some((call) => call.startsWith("type:"))).toBe(false);
});

test("a click on a plain link runs", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ tag: "a", type: null, href: true }) }, ["e1"], {}, clockOf());
  expect(await sessions.act("t1", { action: "click", ref: "e1" })).toEqual({ done: true });
  expect(page.calls).toContain("click:e1");
});

test("typing into a search box in a GET form runs", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ type: "search", form: { method: "get" } }) }, ["e1"], {}, clockOf());
  expect(await sessions.act("t1", { action: "type", ref: "e1", text: "laptop" })).toEqual({ done: true });
  expect(page.calls).toContain("type:e1:laptop:false");
});

test("scroll and wait run under mutating", async () => {
  const { sessions, page } = await sessionsWith({}, [], {}, clockOf());
  expect(await sessions.act("t1", { action: "scroll", amount: 400 })).toEqual({ done: true });
  expect(await sessions.act("t1", { action: "wait", amount: 10 })).toEqual({ done: true });
  expect(page.calls).toContain("scroll:400");
});

test("with maxActions 20 the 21st act is refused and the page is untouched by it", async () => {
  const { sessions, page } = await sessionsWith({}, [], { maxActions: 20 }, clockOf());
  for (let i = 0; i < 20; i += 1) expect(await sessions.act("t1", { action: "scroll", amount: 10 })).toEqual({ done: true });
  const before = page.calls.length;
  const error = await sessions.act("t1", { action: "scroll", amount: 10 }).then(() => null, (e: unknown) => e);
  expect((error as BrowserError).code).toBe("budget_exhausted");
  expect(page.calls.length).toBe(before);
});

test("past maxMinutes the next act is refused", async () => {
  const clock = clockOf();
  const { sessions, page } = await sessionsWith({}, [], { maxMinutes: 5 }, clock);
  expect(await sessions.act("t1", { action: "scroll", amount: 10 })).toEqual({ done: true });
  clock.now += 5 * 60_000 + 1;
  const error = await sessions.act("t1", { action: "scroll", amount: 10 }).then(() => null, (e: unknown) => e);
  expect((error as BrowserError).code).toBe("budget_exhausted");
  expect(page.calls.filter((call) => call.startsWith("scroll:")).length).toBe(1);
});

test("regression: confirm all-actions still holds a link click", async () => {
  const { sessions, page } = await sessionsWith({ e1: info({ tag: "a", type: null, href: true }) }, ["e1"], { confirm: "all-actions" }, clockOf());
  expect(await sessions.act("t1", { action: "click", ref: "e1" })).toEqual({ needs_approval: true });
  expect(page.calls.some((call) => call.startsWith("click:"))).toBe(false);
});
