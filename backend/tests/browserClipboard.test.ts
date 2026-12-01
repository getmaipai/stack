// Clipboard bridge on the viewer socket: paste puts the person's text into the focused field, copy and cut hand the page's selection back.
// Driven through the real websocket route with a stand-in page. Rules under test: only the person holding control with a credential can
// paste or copy; the agent's turn never reaches the page; sizes are capped; the text is never written to the Stack's log.
import { afterEach, describe, expect, test } from "bun:test";
import { serveOptions } from "@/daemon";
import { browserSessions } from "@/lib/browserHub";
import type { PageLike } from "@/lib/browserSessions";
import { homeViewToken } from "@/lib/adultView";
import { CLIP_MAX_CHARS, parseInput } from "@/routes/browserStream";
import { logger } from "@/lib/log";

const SECRET = "correct horse battery staple 9f3";

function page(selection: { text: string; editable: boolean }, calls: string[]): PageLike {
  return {
    async goto(url) { return { status: 200, url }; }, url: () => "https://example.com/", async title() { return "Example"; },
    async snapshotText() { return ""; }, async innerText() { return ""; }, async screenshotPng() { return new Uint8Array([1]); },
    async click() {}, async type() {}, async select() {}, async press() {}, async scroll() {}, async close() {},
    async pointer() {}, async key() {},
    async insertText(text: string) { calls.push(`insert:${text}`); },
    async selectedText(cut: boolean) { calls.push(`selected:${cut}`); return selection; },
  };
}

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(async () => { for (const s of servers.splice(0)) s.stop(true); await browserSessions.close("clip-test"); });

async function open(id: string, token: string | null) {
  const stack = Bun.serve({ ...serveOptions(), port: 0 });
  servers.push(stack);
  const socket = new WebSocket(`ws://127.0.0.1:${stack.port}/stack/v1/browser/sessions/${id}/stream`, { headers: token === null ? {} : { "x-maipai-home-token": token } } as never);
  const messages: Array<Record<string, unknown>> = [];
  socket.onmessage = (event) => { if (typeof event.data === "string") { try { messages.push(JSON.parse(event.data) as Record<string, unknown>); } catch { /* not json */ } } };
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("socket did not open")); });
  return { socket, messages };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("clipboard messages are parsed into a small closed set", () => {
  test("paste carries text up to the cap; copy and cut carry an id", () => {
    expect(parseInput(JSON.stringify({ t: "paste", text: "hello" }))?.paste).toBe("hello");
    expect(parseInput(JSON.stringify({ t: "paste", text: "" }))).toBeNull();
    expect(parseInput(JSON.stringify({ t: "paste", text: "x".repeat(CLIP_MAX_CHARS) }))?.paste?.length).toBe(CLIP_MAX_CHARS);
    expect(parseInput(JSON.stringify({ t: "paste", text: "x".repeat(CLIP_MAX_CHARS + 1) }))).toBeNull();
    expect(parseInput(JSON.stringify({ t: "paste", text: 5 }))).toBeNull();
    expect(parseInput(JSON.stringify({ t: "copy", id: 3 }))?.copy).toEqual({ cut: false, id: 3 });
    expect(parseInput(JSON.stringify({ t: "cut", id: 4 }))?.copy).toEqual({ cut: true, id: 4 });
    expect(parseInput(JSON.stringify({ t: "copy", id: "x" }))).toBeNull();
  });
});

describe("clipboard bridge over the viewer socket", () => {
  test("paste inserts the person's text into the page while the person holds control", async () => {
    const calls: string[] = [];
    browserSessions.add("clip-test", page({ text: "", editable: false }, calls));
    browserSessions.handoff("clip-test", "test");
    const { socket } = await open("clip-test", homeViewToken());
    socket.send(JSON.stringify({ t: "paste", text: `line one\nline two ${SECRET}` }));
    await settle();
    expect(calls).toEqual([`insert:line one\nline two ${SECRET}`]);
    socket.close();
  });

  test("while the agent drives, paste and copy do nothing and nothing comes back", async () => {
    const calls: string[] = [];
    browserSessions.add("clip-test", page({ text: "page secret", editable: false }, calls));
    const { socket, messages } = await open("clip-test", homeViewToken());
    socket.send(JSON.stringify({ t: "paste", text: "from the person" }));
    socket.send(JSON.stringify({ t: "copy", id: 1 }));
    await settle();
    expect(calls).toEqual([]);
    expect(messages.some((m) => m.t === "clip")).toBe(false);
    socket.close();
  });

  test("a viewer with no credential only watches: paste and copy are ignored", async () => {
    const calls: string[] = [];
    browserSessions.add("clip-test", page({ text: "page secret", editable: false }, calls));
    browserSessions.handoff("clip-test", "test");
    const { socket, messages } = await open("clip-test", null);
    socket.send(JSON.stringify({ t: "paste", text: "x" }));
    socket.send(JSON.stringify({ t: "copy", id: 2 }));
    await settle();
    expect(calls).toEqual([]);
    expect(messages.some((m) => m.t === "clip")).toBe(false);
    socket.close();
  });

  test("copy answers the sender with the page's selection and the same id; cut asks the page to remove it", async () => {
    const calls: string[] = [];
    browserSessions.add("clip-test", page({ text: "selected words", editable: true }, calls));
    browserSessions.handoff("clip-test", "test");
    const { socket, messages } = await open("clip-test", homeViewToken());
    socket.send(JSON.stringify({ t: "copy", id: 7 }));
    socket.send(JSON.stringify({ t: "cut", id: 8 }));
    await settle();
    expect(calls).toEqual(["selected:false", "selected:true"]);
    expect(messages.filter((m) => m.t === "clip")).toEqual([{ t: "clip", id: 7, text: "selected words" }, { t: "clip", id: 8, text: "selected words" }]);
    socket.close();
  });

  test("an empty selection still answers (so the page can say nothing was selected)", async () => {
    browserSessions.add("clip-test", page({ text: "", editable: false }, []));
    browserSessions.handoff("clip-test", "test");
    const { socket, messages } = await open("clip-test", homeViewToken());
    socket.send(JSON.stringify({ t: "copy", id: 9 }));
    await settle();
    expect(messages.filter((m) => m.t === "clip")).toEqual([{ t: "clip", id: 9, text: "" }]);
    socket.close();
  });

  test("the text is never written to the Stack's log", async () => {
    const lines: string[] = [];
    const original = logger.appendLine.bind(logger);
    (logger as { appendLine: (line: string) => void }).appendLine = (line: string) => { lines.push(line); };
    try {
      browserSessions.add("clip-test", page({ text: SECRET, editable: true }, []));
      browserSessions.handoff("clip-test", "test");
      const { socket } = await open("clip-test", homeViewToken());
      socket.send(JSON.stringify({ t: "paste", text: SECRET }));
      socket.send(JSON.stringify({ t: "copy", id: 1 }));
      await settle();
      socket.close();
      await settle();
    } finally { (logger as { appendLine: (line: string) => void }).appendLine = original; }
    expect(lines.join("\n")).not.toContain(SECRET);
  });
});
