// BROWSER-25: the agent's actions against real pages in a real local Chromium (skipped when no local headless Chromium is cached).
// Each test goes through BrowserSessions (snapshot refs, act, errors) exactly as an agent does.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BrowserError, BrowserSessions } from "@/lib/browserSessions";
import { pageAdapter } from "@/lib/browserHub";
import { attachPlaywright } from "@/lib/browserPlaywright";
import { localChromium, openLocal } from "./pwHarness";

const pages: Record<string, string> = {
  "/late": `<button id=b disabled onclick="document.title='clicked'">Late</button><script>setTimeout(()=>{b.disabled=false},800)</script>`,
  "/hidden": `<button onclick="document.getElementById('t').style.display='none'">Hide it</button><button id=t>Target</button>`,
  "/iframe": `<h1>Outer</h1><iframe srcdoc="<input placeholder=inner onchange=&quot;top.document.title='typed:'+this.value&quot;><button onclick=&quot;top.document.title='frame-click'&quot;>InFrame</button>"></iframe>`,
  "/select": `<label>Colour <select onchange="document.title='sel:'+this.value"><option value=r>Red</option><option value=g>Green</option></select></label>`,
  "/popup": `<a href="/popped" target="_blank">Open it</a>`,
  "/popped": `<title>Popped</title><button>On popup</button>`,
  "/dialog": `<button onclick="alert('hello');document.title='after-alert'">Alert</button><button onclick="document.title='confirm:'+confirm('sure?')">Ask</button>`,
  "/keys": `<input aria-label=Box value="abc" onkeydown="if(event.key==='Escape')document.title='esc'"><script>document.addEventListener('keydown',e=>{if(e.ctrlKey&&e.key==='k'){document.title='ctrl-k'}})</script>`,
  "/shadow": `<div id=h></div><script>h.attachShadow({mode:'open'}).innerHTML='<button onclick="document.title=\\'shadow-click\\'">InShadow</button>'</script>`,
};
let server: ReturnType<typeof Bun.serve>; let opened: Awaited<ReturnType<typeof openLocal>>; let sessions: BrowserSessions; let titleOf: () => Promise<string>;
const exe = localChromium();

beforeAll(async () => {
  if (exe === null) return;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => new Response(`<!doctype html><title></title>${pages[new URL(r.url).pathname] ?? "x"}`, { headers: { "content-type": "text/html" } }) });
  opened = await openLocal(exe);
});
afterAll(async () => { if (exe === null) return; await pw?.close(); server.stop(true); await opened.close(); });

async function start(path: string): Promise<{ id: string; tree: () => Promise<string>; ref: (re: RegExp) => Promise<string>; act: (a: Record<string, unknown>) => Promise<unknown> }> {
  const id = `s${Math.random().toString(36).slice(2, 8)}`;
  const page = await opened.browser.newPage();
  sessions = new BrowserSessions(() => Date.now(), async () => undefined);
  sessions.add(id, await adapterFor(page));
  titleOf = async () => String(await (sessions.viewer(id).page as unknown as { title(): Promise<string> }).title());
  await sessions.goto(id, `http://127.0.0.1:${server.port}${path}`);
  const tree = async () => (await sessions.snapshot(id)).untrusted_content.tree;
  const ref = async (re: RegExp) => { const line = (await tree()).split("\n").find((l) => re.test(l)); const m = /\[ref=([\w]+)\]/.exec(line ?? ""); if (!m) throw new Error(`no ref for ${re} in\n[${await tree()}] url=${page.url()}`); return m[1]!; };
  return { id, tree, ref, act: (a) => sessions.act(id, a as never) };
}

// Wired by the implementation: the adapter with Playwright attached.
let pw: Awaited<ReturnType<typeof attachPlaywright>>;
async function adapterFor(page: Parameters<typeof pageAdapter>[0]) { pw ??= await attachPlaywright(opened.cdpUrl); return pageAdapter(page, undefined, undefined, undefined, pw); }
const settle = async (want: string) => { for (let i = 0; i < 30 && (await titleOf()) !== want; i++) await Bun.sleep(100); return titleOf(); };

describe.skipIf(exe === null)("agent actions on real pages", () => {
  test("click waits for a late element", async () => {
    const s = await start("/late");
    await s.act({ action: "click", ref: await s.ref(/button "Late"/) });
    expect(await settle("clicked")).toBe("clicked");
  }, 30_000);
  test("a hidden element is a 409 in words", async () => {
    const s = await start("/hidden");
    const target = await s.ref(/button "Target"/);
    await s.act({ action: "click", ref: await s.ref(/button "Hide it"/) });
    const err = await sessions.act(s.id, { action: "click", ref: target }).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserError); expect((err as BrowserError).code).toBe("stale_ref"); expect((err as BrowserError).status).toBe(409);
  }, 30_000);
  test("iframe: click and type reach the frame", async () => {
    const s = await start("/iframe");
    await s.act({ action: "type", ref: await s.ref(/textbox "inner"/), text: "yo", submit: true });
    expect(await settle("typed:yo")).toBe("typed:yo");
    await s.act({ action: "click", ref: await s.ref(/button "InFrame"/) });
    expect(await settle("frame-click")).toBe("frame-click");
  }, 30_000);
  test("select picks an option by its label or value", async () => {
    const s = await start("/select");
    await s.act({ action: "select", ref: await s.ref(/combobox/), value: "Green" });
    expect(await settle("sel:g")).toBe("sel:g");
  }, 30_000);
  test("a target=_blank popup becomes the page the agent sees", async () => {
    const s = await start("/popup");
    await s.act({ action: "click", ref: await s.ref(/link "Open it"/) });
    for (let i = 0; i < 30 && !(await s.tree()).includes("On popup"); i++) await Bun.sleep(100);
    expect(await s.tree()).toContain("On popup");
  }, 30_000);
  test("a JS alert does not hang the action", async () => {
    const s = await start("/dialog");
    await s.act({ action: "click", ref: await s.ref(/button "Alert"/) });
    expect(await settle("after-alert")).toBe("after-alert");
  }, 30_000);
  test("a confirm is dismissed, so the page sees false", async () => {
    const s = await start("/dialog");
    await s.act({ action: "click", ref: await s.ref(/button "Ask"/) });
    expect(await settle("confirm:false")).toBe("confirm:false");
  }, 30_000);
  test("key combinations and Escape", async () => {
    const s = await start("/keys");
    await s.act({ action: "click", ref: await s.ref(/textbox "Box"/) });
    await s.act({ action: "press", key: "Control+k" });
    expect(await settle("ctrl-k")).toBe("ctrl-k");
    await s.act({ action: "press", key: "Escape" });
    expect(await settle("esc")).toBe("esc");
  }, 30_000);
  test("a button inside an open shadow root has a ref", async () => {
    const s = await start("/shadow");
    await s.act({ action: "click", ref: await s.ref(/button "InShadow"/) });
    expect(await settle("shadow-click")).toBe("shadow-click");
  }, 30_000);
});
