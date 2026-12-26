// BROWSER-03c: what an agent (or the viewer) does with a hosted browser session. The machine and its relay come from
// BrowserService, the page from browserDriver, the text view from browserSnapshot. Page content only leaves in a field
// named `untrusted_content`; the rest of every reply is the Stack's own words.
import type { CaptureEvents, CaptureReport } from "@/lib/browserCapture";
import { hostMatches } from "@/egress/relay";
import { buildSnapshot } from "@/lib/browserSnapshot";
import { isDownloadId, type DownloadRecord, type Quarantine } from "@/lib/browserDownloads";
import { detectChallenge, type ChallengeProbe } from "@/lib/browserChallenge";
import { emitWatchEvent } from "@/lib/events";

export type BrowserErrorCode =
  | "bad_address" | "host_resting" | "person_in_control" | "stale_ref" | "needs_approval" | "session_closed" | "bad_request" | "no_room" | "not_found" | "navigation_failed" | "profile_in_use" | "captcha_needs_person" | "needs_person" | "budget_exhausted";

export class BrowserError extends Error {
  constructor(readonly code: BrowserErrorCode, message: string, readonly status: number) { super(message); }
}

/** An element with no box (hidden, collapsed or off the page) cannot be clicked or typed into: say so in words, as a 409 the agent can act on, never an unexpected failure. */
export function hiddenElementError(error: unknown): unknown {
  const text = error instanceof Error ? error.message : "";
  if (/Timeout \d+ms exceeded/i.test(text)) return new BrowserError("stale_ref", "The page was too slow: that element did not become ready in time. Wait a moment, take a new snapshot, and try again with an element that is visible.", 409);
  if (/box model|not visible|no (content )?quads|could not find node|node.*detached|intercepts pointer|not enabled|not stable|not attached|not found|strict mode/i.test(text)) return new BrowserError("stale_ref", "That element is not available on the page right now (hidden, collapsed, disabled, covered or gone). Take a new snapshot, scroll to it or open the menu that holds it, and use an element that is visible.", 409);
  return error;
}

/** What an element actually is, judged from the element and its form alone: never from words, labels or names. Lowercase values throughout. */
export interface ElementInfo {
  tag: string;
  type: string | null;
  autocomplete: string | null;
  inputmode: string | null;
  /** True for an `<a>` with an href. */
  href: boolean;
  /** The enclosing form, method lowercased (default "get"), or null when the element sits in no form. */
  form: { method: string } | null;
}

/** The few puppeteer calls this layer uses, so tests can stand in for a real page. */
export interface PageLike {
  goto(url: string): Promise<{ status: number; url: string }>;
  url(): string;
  frameUrls?(): string[];
  hasSelector?(sel: string): Promise<boolean>;
  title(): Promise<string>;
  /** Playwright's AI snapshot of the page (text with refs). */
  snapshotText(): Promise<string>;
  /** What an ref really is (tag, type, form), for the secret-field and mutating guards. Absent where the driver cannot say (tests). */
  describe?(ref: string): Promise<ElementInfo | null>;
  innerText(): Promise<string>;
  screenshotPng(): Promise<Uint8Array>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string, submit: boolean): Promise<void>;
  select(ref: string, value: string): Promise<void>;
  press(key: string): Promise<void>;
  scroll(dy: number): Promise<void>;
  close(): Promise<void>;
  /** The viewer's picture and sound (BROWSER-19): one capture of the machine's real screen, started when a viewer opens the stream. Absent where there is no machine (tests). */
  startCapture?(events: CaptureEvents): CaptureHandle;
  /** A person's pointer and keys, in page pixels. */
  pointer(event: PointerInput): Promise<void>;
  key(event: KeyInput): Promise<void>;
  /** The person's pasted text, put into the focused field as one insertion (never typed key by key, never logged). */
  insertText?(text: string): Promise<void>;
  /** The page's current selection, as text; `cut` also removes it when it sits in an editable field. A password field is never read. */
  selectedText?(cut: boolean): Promise<{ text: string; editable: boolean }>;
  /** A person's toolbar (all optional: a stand-in page may leave them out). */
  back?(): Promise<void>;
  forward?(): Promise<void>;
  reload?(): Promise<void>;
  stop?(): Promise<void>;
  /** The page's window follows the viewer's pane, so the picture is sharp and never stretched. */
  resize?(width: number, height: number): Promise<void>;
  /** What the toolbar shows: is a page loading, can it go back or forward, and its title. */
  readout?(): Promise<{ loading: boolean; canBack: boolean; canForward: boolean; title: string }>;
}

export interface CaptureHandle {
  stop(): Promise<void>;
  /** Sound on or off for this viewer; says whether the machine has sound at all. */
  setSound(on: boolean): boolean;
  /** The pane's size in CSS pixels, so the picture is that big in real pixels. */
  resize(cssWidth: number, cssHeight: number): void;
  report(elapsedMs: number): CaptureReport;
  /** The region being captured now, in real pixels. */
  readonly currentSize: { width: number; height: number };
}

export type PointerInput = { type: "move" | "down" | "up" | "wheel"; x: number; y: number; button?: "left" | "right" | "middle"; dy?: number };
/** `mods` is the held modifiers as bits: alt 1, ctrl 2, meta 4, shift 8 (the CDP numbering). */
export type KeyInput = { type: "down" | "up" | "char"; key: string; text?: string; mods?: number };

export type Controller = "agent" | "person";
export type SessionState = "ready" | "waiting_for_you" | "closed";

export interface SessionView {
  id: string;
  state: SessionState;
  controller: Controller;
  confirm: "none" | "all-actions" | "mutating";
  /** The connection this session was started on: a route name, `direct`, or null when the rules chose. */
  egress: string | null;
  resting_hosts: string[];
  address: string;
  /** The one action waiting for a person (confirm all-actions), as plain words; never page text. */
  held: { action: string; ref: string | null } | null;
  /** Whether this session may keep downloads (in a quarantine inside its machine). */
  downloads: boolean;
  /** The saved profile this session started from and saves to at close, or null. */
  profile: string | null;
  reason: string | null;
  /** Whether this session keeps page history. */
  history: boolean;
  max_minutes: number | null;
  max_actions: number | null;
  /** Act calls counted so far, including wait and held ones. */
  actions: number;
}

/** What a session with downloads on holds: the counting rules, and a reader for one file that does not interpret it. */
export interface DownloadAccess { quarantine: Quarantine; read(id: string): ReadableStream<Uint8Array> }

export interface ActRequest {
  action: "click" | "type" | "press" | "select" | "scroll" | "wait";
  ref?: string;
  text?: string;
  key?: string;
  value?: string;
  submit?: boolean;
  /** scroll: pixels, positive is down. wait: milliseconds. */
  amount?: number;
}

interface Held { request: ActRequest }

interface Live {
  page: PageLike;
  controller: Controller;
  confirm: "none" | "all-actions" | "mutating";
  /** The route name the session was started with; null when the rules chose. */
  egress: string | null;
  refs: Set<string>;
  snapshotId: number;
  resting: Set<string>;
  lastGotoAt: Map<string, number>;
  held: Held | null;
  reason: string | null;
  closed: boolean;
  downloads: DownloadAccess | null;
  profile: string | null;
  keyName: string | null;
  captchaResting: Set<string>;
  needsPersonOpen: boolean;
  /** When the session was added, from this.now(). */
  startedAt: number;
  /** Act calls counted so far, including wait and held ones. */
  actions: number;
  maxMinutes: number | null;
  maxActions: number | null;
  history: boolean;
}

export const MIN_GOTO_GAP_MS = 2000;
const MAX_WAIT_MS = 10_000;
const MAX_TEXT_CHARS = 20_000;
const RESTING_STATUSES = new Set([429]);

const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ""; } };

export class BrowserSessions {
  private readonly live = new Map<string, Live>();
  constructor(private readonly now: () => number = Date.now, private readonly sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms)) {}

  add(id: string, page: PageLike, opts: { confirm?: "none" | "all-actions" | "mutating"; egress?: string | null; downloads?: DownloadAccess | null; profile?: string | null; keyName?: string | null; maxMinutes?: number | null; maxActions?: number | null; history?: boolean } = {}): void {
    this.live.set(id, { page, controller: "agent", confirm: opts.confirm ?? "none", egress: opts.egress ?? null, refs: new Set(), snapshotId: 0, resting: new Set(), captchaResting: new Set(), lastGotoAt: new Map(), held: null, reason: null, closed: false, downloads: opts.downloads ?? null, profile: opts.profile ?? null, keyName: opts.keyName ?? null, needsPersonOpen: false, startedAt: this.now(), actions: 0, maxMinutes: opts.maxMinutes ?? null, maxActions: opts.maxActions ?? null, history: opts.history ?? true });
  }

  private need(id: string): Live {
    const s = this.live.get(id);
    if (!s) throw new BrowserError("not_found", "No browser session has this id. List the sessions and use one of those ids.", 404);
    if (s.closed) throw new BrowserError("session_closed", "This session ended. Start a new one.", 410);
    return s;
  }

  /** For an agent call: a person's turn is private, so the agent is refused while they hold control. */
  /** Called whenever a person or an agent uses a session, so the host can close one nobody uses (stack.browser.idle_minutes). */
  onActivity?: (id: string) => void;

  private agentTurn(id: string): Live {
    const s = this.need(id);
    this.onActivity?.(id);
    if (s.controller === "person") throw new BrowserError("person_in_control", "A person is using this session. Wait until they hand it back.", 409);
    return s;
  }

  list(): SessionView[] { return [...this.live.keys()].map((id) => this.view(id)); }

  view(id: string): SessionView {
    const s = this.need(id);
    return { id, state: s.controller === "person" ? "waiting_for_you" : "ready", controller: s.controller, confirm: s.confirm, egress: s.egress, resting_hosts: [...s.resting], address: s.page.url(), held: s.held === null ? null : { action: s.held.request.action, ref: s.held.request.ref ?? null }, downloads: s.downloads !== null, profile: s.profile, reason: s.reason, history: s.history, max_minutes: s.maxMinutes, max_actions: s.maxActions, actions: s.actions };
  }

  private async challenge(s: Live): Promise<boolean> {
    const page: ChallengeProbe = { frameUrls: () => s.page.frameUrls?.() ?? [], hasSelector: (sel) => s.page.hasSelector?.(sel) ?? Promise.resolve(false), title: () => s.page.title(), innerText: () => s.page.innerText() };
    return await detectChallenge(page) !== null;
  }

  private needsPerson(id: string, s: Live, host: string, reason: string): never {
    s.resting.add(host); s.captchaResting.add(host); s.controller = "person"; s.reason = reason;
    if (!s.needsPersonOpen) { s.needsPersonOpen = true; emitWatchEvent("browser.needs_person", { session: id, host, reason, key_name: s.keyName, needed: true }); }
    throw new BrowserError("captcha_needs_person", `${reason}. Stop here. Do not retry. Tell the user a person must press Take over in the Browser page and solve the check.`, 409);
  }

  async goto(id: string, address: string): Promise<{ address: string; status: number }> {
    const s = this.agentTurn(id);
    let url: URL;
    try { url = new URL(address); } catch { throw new BrowserError("bad_address", "Only http and https addresses can be opened.", 422); }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new BrowserError("bad_address", "Only http and https addresses can be opened.", 422);
    const host = url.hostname;
    if ([...s.resting].some((resting) => hostMatches(host, resting))) {
      throw new BrowserError("host_resting", `${host} asked for a check only a person can pass. An agent may not continue on that site in this session.`, 409);
    }
    const last = s.lastGotoAt.get(host);
    if (last !== undefined && this.now() - last < MIN_GOTO_GAP_MS) await this.sleep(MIN_GOTO_GAP_MS - (this.now() - last));
    s.lastGotoAt.set(host, this.now());
    let result: { status: number; url: string };
    try { result = await s.page.goto(url.toString()); } catch (error) {
      throw new BrowserError("navigation_failed", `The page did not load (${error instanceof Error ? error.message.slice(0, 160) : "no message"}). Check the address, or the session's route and allowed sites, then try again.`, 502);
    }
    if (RESTING_STATUSES.has(result.status)) s.resting.add(hostOf(result.url) || host);
    if (await this.challenge(s)) this.needsPerson(id, s, hostOf(s.page.url()) || host, "This site wants you to prove you are a person");
    return { address: result.url, status: result.status };
  }

  async snapshot(id: string, opts: { subtree?: string; maxChars?: number } = {}): Promise<{ snapshot_id: number; address: string; truncated: boolean; untrusted_content: { title: string; tree: string } }> {
    const s = this.agentTurn(id);
    const built = buildSnapshot(await s.page.snapshotText(), { ...(opts.subtree === undefined ? {} : { subtree: opts.subtree }), ...(opts.maxChars === undefined ? {} : { maxChars: opts.maxChars }) });
    s.refs = built.refs;
    s.snapshotId += 1;
    return { snapshot_id: s.snapshotId, address: s.page.url(), truncated: built.truncated, untrusted_content: { title: await s.page.title(), tree: built.text } };
  }

  async extract(id: string): Promise<{ address: string; truncated: boolean; untrusted_content: { text: string } }> {
    const s = this.agentTurn(id);
    const text = await s.page.innerText();
    return { address: s.page.url(), truncated: text.length > MAX_TEXT_CHARS, untrusted_content: { text: text.slice(0, MAX_TEXT_CHARS) } };
  }

  async screenshot(id: string): Promise<Uint8Array> {
    return this.agentTurn(id).page.screenshotPng();
  }

  /** Runs one action, or holds it for a person when the session confirms it (all-actions, or mutating and the element says it is not safe). */
  async act(id: string, request: ActRequest): Promise<{ done: true } | { needs_approval: true }> {
    const s = this.agentTurn(id);
    this.checkBudget(s);
    s.actions += 1;
    this.check(s, request);
    await this.secretGate(id, s, request);
    if (s.confirm === "all-actions" && request.action !== "wait") {
      s.held = { request };
      return { needs_approval: true };
    }
    if (s.confirm === "mutating") {
      const info = (request.action === "click" || request.action === "type") && request.ref !== undefined ? await s.page.describe?.(request.ref) ?? null : null;
      if (!isMutatingSafe(request, info)) {
        s.held = { request };
        return { needs_approval: true };
      }
    }
    await this.run(s, request);
    if (["click", "type", "press", "select"].includes(request.action) && await this.challenge(s)) this.needsPerson(id, s, hostOf(s.page.url()), "This site wants you to prove you are a person");
    return { done: true };
  }

  /** Time and action budgets, checked before anything else touches the session. Every act call counts, wait and held ones included. */
  private checkBudget(s: Live): void {
    if (s.maxMinutes !== null && this.now() - s.startedAt > s.maxMinutes * 60_000) {
      throw new BrowserError("budget_exhausted", "This session used its time budget. End it and tell the person what you found so far.", 409);
    }
    if (s.maxActions !== null && s.actions >= s.maxActions) {
      throw new BrowserError("budget_exhausted", `This session used its action budget: action ${s.actions + 1} is refused when the max is ${s.maxActions}. End it and tell the person what you found so far.`, 409);
    }
  }

  /** A password, one-time-code or card field is a person's to fill, in every confirm mode: describe the element, and hand the session over instead of typing. */
  private async secretGate(id: string, s: Live, request: ActRequest): Promise<void> {
    if (request.action !== "type" || request.ref === undefined || !s.refs.has(request.ref)) return;
    const info = await s.page.describe?.(request.ref) ?? null;
    if (info !== null && isSecretField(info)) {
      this.handoff(id, "A password, code or card field needs a person");
      throw new BrowserError("needs_person", "That is a password, one-time-code or card field. Stop here. Do not retry. Tell the person to press Take over in the Browser page and fill it in.", 409);
    }
  }

  /** A person answers the one held action. */
  async approve(id: string): Promise<void> {
    const s = this.need(id);
    const held = s.held;
    if (!held) throw new BrowserError("bad_request", "Nothing is waiting for approval in this session.", 409);
    s.held = null;
    this.check(s, held.request);
    await this.secretGate(id, s, held.request);
    await this.run(s, held.request);
  }

  refuse(id: string): void {
    const s = this.need(id);
    if (!s.held) throw new BrowserError("bad_request", "Nothing is waiting for approval in this session.", 409);
    s.held = null;
  }

  handoff(id: string, reason: string): SessionView {
    const s = this.need(id);
    s.controller = "person";
    s.reason = reason.slice(0, 300);
    if (!s.needsPersonOpen) { s.needsPersonOpen = true; emitWatchEvent("browser.needs_person", { session: id, host: hostOf(s.page.url()), reason: s.reason, key_name: s.keyName, needed: true }); }
    return this.view(id);
  }

  async resume(id: string): Promise<SessionView> {
    const s = this.need(id);
    if (s.captchaResting.size > 0) {
      const still = await this.challenge(s);
      if (still) { s.reason = "This site wants you to prove you are a person"; return this.view(id); }
      for (const host of s.captchaResting) s.resting.delete(host);
      s.captchaResting.clear();
    }
    if (s.needsPersonOpen) { s.needsPersonOpen = false; emitWatchEvent("browser.needs_person", { session: id, host: hostOf(s.page.url()), reason: s.reason, key_name: s.keyName, needed: false }); }
    s.controller = "agent";
    s.reason = null;
    s.refs = new Set(); // whatever the person did changed the page: the agent must look again
    return this.view(id);
  }

  /** Metadata of the files in this session's quarantine. A file name comes from a page, so it travels only inside `untrusted_content`. Not a read of any file. */
  downloads(id: string): { cap_bytes: number; files: Array<Omit<DownloadRecord, "name"> & { untrusted_content: { name: string } }> } {
    const s = this.need(id);
    this.onActivity?.(id);
    if (s.downloads === null) throw new BrowserError("bad_request", "This session was started without downloads. Start a new session with downloads on to keep files.", 409);
    return { cap_bytes: s.downloads.quarantine.cap, files: s.downloads.quarantine.list().map(({ name, ...rest }) => ({ ...rest, untrusted_content: { name } })) };
  }

  /**
   * Copies one quarantined file out, as bytes to save. Only while a person holds control: an agent's turn can list files but never
   * read one, so a file a page handed over is never opened by the agent. The Stack itself never parses or runs it.
   */
  downloadFile(id: string, downloadId: string): { name: string; bytes: number; stream: ReadableStream<Uint8Array> } {
    const s = this.need(id);
    this.onActivity?.(id);
    if (s.downloads === null) throw new BrowserError("bad_request", "This session was started without downloads. Start a new session with downloads on to keep files.", 409);
    if (s.controller !== "person") throw new BrowserError("person_in_control", "Only a person may copy a quarantined file out. Take over the session first; an agent may not read downloaded files.", 409);
    const record = isDownloadId(downloadId) ? s.downloads.quarantine.get(downloadId) : undefined;
    if (!record) throw new BrowserError("not_found", "This session has no download with that id. List the downloads and use one of those ids.", 404);
    if (record.state !== "ready") throw new BrowserError("bad_request", record.reason ?? "That download is not finished yet.", 409);
    return { name: record.name, bytes: record.bytes, stream: s.downloads.read(record.id) };
  }

  /** The viewer's side: who holds control right now, and the page for pictures and a person's input. Input is refused while the agent drives. */
  viewer(id: string): { page: PageLike; controller: () => Controller } {
    const s = this.need(id);
    this.onActivity?.(id);
    return { page: s.page, controller: () => s.controller };
  }

  async close(id: string): Promise<void> {
    const s = this.live.get(id);
    if (!s) return;
    s.closed = true;
    if (s.needsPersonOpen) emitWatchEvent("browser.needs_person", { session: id, host: hostOf(s.page.url()), reason: s.reason, key_name: s.keyName, needed: false });
    this.live.delete(id);
    await s.page.close().catch(() => undefined);
  }

  /** Validates an action against the latest snapshot before anything touches the page. */
  private check(s: Live, request: ActRequest): void {
    if (request.action === "wait" || request.action === "press" || request.action === "scroll") return;
    if (request.ref === undefined || !s.refs.has(request.ref)) {
      throw new BrowserError("stale_ref", "The page changed since that snapshot. Take a new snapshot and use its refs.", 409);
    }
  }

  private async run(s: Live, request: ActRequest): Promise<void> {
    const ref = request.ref ?? "";
    try { await this.perform(s, request, ref); } catch (error) { throw hiddenElementError(error); }
  }

  private async perform(s: Live, request: ActRequest, ref: string): Promise<void> {
    switch (request.action) {
      case "click": await s.page.click(ref); return;
      case "type": await s.page.type(ref, request.text ?? "", request.submit === true); return;
      case "select": await s.page.select(ref, request.value ?? ""); return;
      case "press": await s.page.press(request.key ?? "Enter"); return;
      case "scroll": await s.page.scroll(request.amount ?? 600); return;
      case "wait": await this.sleep(Math.min(Math.max(request.amount ?? 500, 0), MAX_WAIT_MS)); return;
    }
  }
}

// Guards below are pure: they judge only the element and its form, never words, labels or names.
const SECRET_AUTOCOMPLETE = ["one-time-code", "current-password", "new-password"];
const PLAIN_INPUT_TYPES = new Set(["text", "search", "url", "email", "tel", "number"]);

/** True when only a person should fill this field: a password, a one-time code, or card data. inputmode is not relevant here. */
export function isSecretField(info: ElementInfo): boolean {
  if (info.type === "password") return true;
  const ac = info.autocomplete;
  if (ac !== null) {
    for (const token of ac.toLowerCase().split(/\s+/)) {
      if (SECRET_AUTOCOMPLETE.includes(token) || token.startsWith("cc-")) return true;
    }
  }
  return false;
}

/** True when the field takes plain text: a textarea, or an input whose type takes words. Never a secret field. */
export function isPlainTextField(info: ElementInfo): boolean {
  if (isSecretField(info)) return false;
  if (info.tag === "textarea") return true;
  if (info.tag === "input" && (info.type === null || PLAIN_INPUT_TYPES.has(info.type))) return true;
  return false;
}

/** Under confirm "mutating": is this action safe to run without a person? Only scrolls, waits, clicks on real links, and plain typing into a plain-text field in a GET form (or no form). */
export function isMutatingSafe(request: ActRequest, info: ElementInfo | null): boolean {
  switch (request.action) {
    case "scroll":
    case "wait":
      return true;
    case "click":
      return info !== null && info.href && info.tag === "a";
    case "type":
      return info !== null && isPlainTextField(info) && (info.form === null || info.form.method === "get");
    default:
      return false;
  }
}
