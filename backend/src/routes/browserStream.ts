// BROWSER-04a: GET /stack/v1/browser/sessions/{id}/stream, the viewer's websocket. Pictures go out as binary JPEG frames (newest only),
// state as small JSON text frames; a person's pointer and keys come in as JSON text frames and are passed to the page only while the
// person holds control. Keys are never stored or logged. A browser page from another origin may not open it.
import { Hono } from "hono";
import { upgradeWebSocket } from "@/routes/speech";
import { BrowserError } from "@/lib/browserSessions";
import { browserSessions } from "@/lib/browserHub";
import type { KeyInput, PointerInput } from "@/lib/browserSessions";
import { tokenMatches } from "@/lib/requestGuard";
import { HOME_TOKEN_HEADER } from "@/lib/adultView";
import { ADMIN_COOKIE } from "@/lib/adminGuard";
import { validateSession } from "@/lib/adminAuth";

/** Loopback or the same host as the request: a page from anywhere else (a site the browser itself visited) is refused. */
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined || origin === "") return true; // not a browser page: a program with its own credentials
  try {
    const url = new URL(origin);
    return host !== undefined && url.host === host;
  } catch { return false; }
}

const POINTER = new Set(["move", "down", "up", "wheel"]);
const KEY = new Set(["down", "up", "char"]);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(-20_000, Math.min(20_000, v)) : 0);

export function parseInput(text: string): { pointer?: PointerInput; key?: KeyInput; nav?: string } | null {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (raw.t === "pointer" && typeof raw.type === "string" && POINTER.has(raw.type)) {
    const button = raw.button === "right" || raw.button === "middle" ? raw.button : "left";
    return { pointer: { type: raw.type as PointerInput["type"], x: num(raw.x), y: num(raw.y), button, dy: num(raw.dy) } };
  }
  if (raw.t === "key" && typeof raw.type === "string" && KEY.has(raw.type) && typeof raw.key === "string" && raw.key.length <= 40) {
    return { key: { type: raw.type as KeyInput["type"], key: raw.key, ...(typeof raw.text === "string" && raw.text.length <= 8 ? { text: raw.text } : {}) } };
  }
  if (raw.t === "nav" && typeof raw.url === "string" && raw.url.length <= 2048) {
    try { const url = new URL(raw.url); if (url.protocol === "http:" || url.protocol === "https:") return { nav: url.toString() }; } catch { /* not an address */ }
  }
  return null;
}

/**
 * A person's input drives a real browser, so it needs a credential like any write: Home's token (Home's relay sends it) or a signed-in admin
 * session cookie from the Stack's own admin page. Watching needs neither (reads are open on loopback, as every other read is).
 */
export async function inputAuthorized(headers: { get(name: string): string | null | undefined }): Promise<boolean> {
  try {
    if (tokenMatches(headers.get(HOME_TOKEN_HEADER) ?? null)) return true;
    const cookie = (headers.get("cookie") ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${ADMIN_COOKIE}=`));
    const value = cookie === undefined ? "" : cookie.slice(ADMIN_COOKIE.length + 1);
    if (value === "" || !headers.get("origin")) return false; // the cookie path is the admin page only, which always sends its own Origin
    return (await validateSession(value)) !== null;
  } catch { return false; }
}

export const browserStreamRoutes = new Hono();
browserStreamRoutes.get("/:id/stream", async (c, next) => {
  if (!originAllowed(c.req.header("origin"), c.req.header("host"))) return c.json({ error: "This page may not open the browser viewer. Open it from the Stack or Home." }, 403);
  try { browserSessions.view(c.req.param("id")); } catch (error) {
    if (error instanceof BrowserError) return c.json({ error: error.message }, error.status as 404);
    throw error;
  }
  return next();
}, upgradeWebSocket((c) => {
  const id = c.req.param("id") ?? "";
  const allowed = inputAuthorized({ get: (name: string) => c.req.header(name) });
  let stop: (() => Promise<void>) | null = null;
  let last = "";
  const stateTimer: { id?: ReturnType<typeof setInterval> } = {};
  return {
    async onOpen(_event, client) {
      const viewer = browserSessions.viewer(id);
      const sendState = (): void => { const now = JSON.stringify({ t: "state", controller: viewer.controller(), address: viewer.page.url() }); if (now !== last) { last = now; client.send(now); } };
      sendState();
      stateTimer.id = setInterval(sendState, 500);
      stop = await viewer.page.startScreencast((jpeg) => { client.send(jpeg as Uint8Array<ArrayBuffer>); });
    },
    async onMessage(event) {
      if (typeof event.data !== "string") return;
      const viewer = browserSessions.viewer(id);
      if (viewer.controller() !== "person") return; // the agent is driving: a person watches until the session is handed to them
      if (!(await allowed)) return; // a viewer with no credential only watches
      const input = parseInput(event.data);
      if (input?.pointer) await viewer.page.pointer(input.pointer).catch(() => undefined);
      if (input?.key) await viewer.page.key(input.key).catch(() => undefined);
      if (input?.nav) await viewer.page.goto(input.nav).catch(() => undefined); // the site lists and the route apply at the relay as for the agent
    },
    async onClose() {
      if (stateTimer.id !== undefined) clearInterval(stateTimer.id);
      await stop?.().catch(() => undefined);
    },
  };
}));
