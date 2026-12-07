// BROWSER-04a: GET /stack/v1/browser/sessions/{id}/stream, the viewer's websocket. Pictures and sound go out as binary frames (H.264 marker 0x56, Opus marker 0x41, one capture clock),
// state as small JSON text frames; a person's pointer and keys come in as JSON text frames and are passed to the page only while the
// person holds control. Keys and clipboard text are never stored or logged. A browser page from another origin may not open it.
import { Hono } from "hono";
import { upgradeWebSocket } from "@/routes/speech";
import { BrowserError } from "@/lib/browserSessions";
import { browserSessions, historyOwner } from "@/lib/browserHub";
import { recordVisit } from "@/lib/browserHistory";
import type { KeyInput, PointerInput } from "@/lib/browserSessions";
import { tokenMatches } from "@/lib/requestGuard";
import { HOME_TOKEN_HEADER } from "@/lib/adultView";
import { ADMIN_COOKIE } from "@/lib/adminGuard";
import { validateSession } from "@/lib/adminAuth";
import { logger } from "@/lib/log";
import type { CaptureHandle } from "@/lib/browserSessions";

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

const DANGEROUS_SCHEME = /^(javascript|file|chrome|chrome-error|data|about|view-source|blob|ftp|filesystem|devtools|vbscript):/i;
const CONTROLS = new Set(["back", "forward", "reload", "stop"]);
/** The most text one paste or one copy carries, in characters. Larger is refused, never cut: half a password or a half-pasted paragraph is worse than a clear "too long". */
export const CLIP_MAX_CHARS = 16_000;

/**
 * What a person typed in the address bar, as an address to open: a full http or https address is kept; text that looks like a site
 * ("example.com", "localhost:3000") gets https; anything else is a search. A scheme that could reach the machine itself is refused.
 */
export function addressFrom(text: string): string | null {
  const typed = text.trim();
  if (typed === "" || typed.length > 2048 || DANGEROUS_SCHEME.test(typed)) return null;
  try {
    if (/^https?:\/\//i.test(typed)) { const url = new URL(typed); return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null; }
    if (!/\s/.test(typed) && (/^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$/i.test(typed) || /^localhost(:\d+)?([/?#].*)?$/i.test(typed))) return new URL(`https://${typed}`).toString();
    return `https://duckduckgo.com/?q=${encodeURIComponent(typed)}`;
  } catch { return null; }
}

export function parseInput(text: string): { pointer?: PointerInput; key?: KeyInput; nav?: string; control?: "back" | "forward" | "reload" | "stop"; resize?: { width: number; height: number; scale: number }; audio?: boolean; video?: boolean; keyframe?: boolean; paste?: string; copy?: { cut: boolean; id: number } } | null {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (raw.t === "pointer" && typeof raw.type === "string" && POINTER.has(raw.type)) {
    const button = raw.button === "right" || raw.button === "middle" ? raw.button : "left";
    return { pointer: { type: raw.type as PointerInput["type"], x: num(raw.x), y: num(raw.y), button, dy: num(raw.dy) } };
  }
  if (raw.t === "key" && typeof raw.type === "string" && KEY.has(raw.type) && typeof raw.key === "string" && raw.key.length <= 40) {
    return { key: { type: raw.type as KeyInput["type"], key: raw.key, ...(typeof raw.text === "string" && raw.text.length <= 8 ? { text: raw.text } : {}), ...(typeof raw.mods === "number" && Number.isInteger(raw.mods) && raw.mods > 0 && raw.mods <= 15 ? { mods: raw.mods } : {}) } };
  }
  if (raw.t === "paste" && typeof raw.text === "string" && raw.text.length > 0 && raw.text.length <= CLIP_MAX_CHARS) return { paste: raw.text };
  if ((raw.t === "copy" || raw.t === "cut") && typeof raw.id === "number" && Number.isSafeInteger(raw.id)) return { copy: { cut: raw.t === "cut", id: raw.id } };
  if (raw.t === "nav" && typeof raw.url === "string") { const nav = addressFrom(raw.url); if (nav !== null) return { nav }; }
  if (typeof raw.t === "string" && CONTROLS.has(raw.t)) return { control: raw.t as "back" | "forward" | "reload" | "stop" };
  if (raw.t === "audio" && typeof raw.on === "boolean") return { audio: raw.on };
  if (raw.t === "video" && typeof raw.on === "boolean") return { video: raw.on };
  if (raw.t === "keyframe") return { keyframe: true };
  if (raw.t === "resize" && typeof raw.width === "number" && typeof raw.height === "number" && Number.isFinite(raw.width) && Number.isFinite(raw.height)) return { resize: { width: raw.width, height: raw.height, scale: typeof raw.scale === "number" && Number.isFinite(raw.scale) ? Math.max(1, Math.min(2, raw.scale)) : 1 } };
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
  let recorded = ""; // the last address put in the visited list: a page counts once it has finished loading
  let navError: string | null = null; // the last address that would not open, in words; cleared by the next try
  let sendNow: (() => Promise<void>) | null = null;
  let capture: CaptureHandle | null = null;
  let sizing: Promise<void> = Promise.resolve();
  let captureLog: ReturnType<typeof setInterval> | undefined;
  const stateTimer: { id?: ReturnType<typeof setInterval> } = {};
  return {
    async onOpen(_event, client) {
      const viewer = browserSessions.viewer(id);
      const sendState = async (): Promise<void> => {
        const status = await viewer.page.readout?.().catch(() => null);
        const now = JSON.stringify({ t: "state", controller: viewer.controller(), address: viewer.page.url(), title: status?.title ?? "", loading: status?.loading ?? false, can_back: status?.canBack ?? false, can_forward: status?.canForward ?? false, error: navError });
        if (now !== last) { last = now; client.send(now); }
        const where = viewer.page.url();
        if (status && !status.loading && where !== recorded) { recorded = where; try { if (browserSessions.view(id).history) recordVisit(historyOwner(id), where, status.title ?? ""); } catch { /* suggestions are a convenience: never break the viewer */ } }
      };
      sendNow = sendState;
      void sendState();
      stateTimer.id = setInterval(() => { void sendState(); }, 400);
      const say = (text: string): void => { try { client.send(text); } catch { /* the viewer left */ } };
      // One capture of the machine's real screen and sound (BROWSER-19). It starts with the viewer; a pane size restarts it, a key frame comes every second.
      capture = viewer.page.startCapture?.({
        send: (frame) => { try { client.send(frame as Uint8Array<ArrayBuffer>); } catch { /* the viewer left */ } },
        soundUnavailable: () => say(JSON.stringify({ t: "audio", state: "unavailable" })),
        gone: (why) => say(JSON.stringify({ t: "video", state: "unavailable", reason: why.slice(0, 200) })),
        restarted: () => say(JSON.stringify({ t: "video", state: "restart" })),
      }) ?? null;
      if (capture === null) say(JSON.stringify({ t: "video", state: "unavailable", reason: "This session has no browser machine to capture." }));
      // One line every 5 s: pictures, key frames, data rate and the gap between pictures as the capture clock saw them (how a choppy picture is traced to the capture or the link).
      let at = Date.now();
      captureLog = setInterval(() => { const now = Date.now(); const report = capture?.report(now - at); at = now; if (report !== undefined && report.unitsOut > 0) logger.appendLine(JSON.stringify({ event: "browser.capture", ...report })); }, 5000);
    },
    async onMessage(event, client) {
      if (typeof event.data !== "string") return;
      const viewer = browserSessions.viewer(id);
      const say = (text: string): void => { try { client.send(text); } catch { /* the viewer left */ } };
      const parsed = parseInput(event.data);
      if (parsed?.video !== undefined) { say(JSON.stringify({ t: "video", state: capture === null ? "unavailable" : "on" })); return; } // the picture is always on while the stream is open
      if (parsed?.keyframe) return; // a key frame comes every second by itself
      const wanted = parsed?.audio;
      if (wanted !== undefined) { // Sound is listening, not driving: any viewer may switch it, whoever holds control.
        const available = capture?.setSound(wanted) ?? false;
        say(JSON.stringify({ t: "audio", state: !wanted ? "off" : available ? "on" : "unavailable" }));
        return;
      }
      if (viewer.controller() !== "person") return; // the agent is driving: a person watches until the session is handed to them
      if (!(await allowed)) return; // a viewer with no credential only watches
      const input = parseInput(event.data);
      if (input?.pointer) await viewer.page.pointer(input.pointer).catch(() => undefined);
      if (input?.key) await viewer.page.key(input.key).catch(() => undefined);
      // The clipboard bridge. The person's text goes into the focused field and the page's selection comes back to this viewer only. Neither is stored or logged,
      // and both sit behind the person-holds-control and credential checks above, so an agent's turn can neither put text in nor read a selection out.
      if (input?.paste !== undefined) await viewer.page.insertText?.(input.paste).catch(() => undefined);
      if (input?.copy) {
        const picked = await viewer.page.selectedText?.(input.copy.cut).catch(() => undefined);
        say(JSON.stringify({ t: "clip", id: input.copy.id, text: picked?.text ?? "" }));
      }
      if (input?.control) await viewer.page[input.control]?.().catch(() => undefined);
      if (input?.resize) { // one at a time and in order, so the window and the picture always end on the newest size
        const { width, height } = input.resize;
        sizing = sizing.then(async () => { await viewer.page.resize?.(width, height).catch(() => undefined); capture?.resize(width, height); });
        await sizing;
      }
      if (input?.nav) {
        navError = null;
        // The site lists and the route apply at the relay as for the agent.
        await viewer.page.goto(input.nav).catch((error: unknown) => { navError = `That address did not open (${error instanceof Error ? error.message.slice(0, 120) : "no reason given"}). Check it, or the session's route and allowed sites.`; });
        void sendNow?.();
      }
    },
    async onClose() {
      if (stateTimer.id !== undefined) clearInterval(stateTimer.id);
      if (captureLog !== undefined) clearInterval(captureLog);
      await capture?.stop().catch(() => undefined);
      capture = null;
    },
  };
}));
