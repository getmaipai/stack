// BROWSER-03d: puts the pieces together for the routes. BrowserService owns machines, browserDriver the Chromium link,
// BrowserSessions the agent rules. Nothing here talks HTTP.
import { platform } from "node:os";
import type { Browser, Page } from "puppeteer-core";
import { startRelay } from "@/egress/relay";
import { settingValues } from "@/settings";
import { memoryWatchdog } from "@/lib/memoryWatchdog";
import { dataDir } from "@/lib/paths";
import { browserService } from "@/lib/browserService";
import { openBrowser, openPage, preparePage } from "@/lib/browserDriver";
import { BrowserCapture, captureSize, viewportFor, type CaptureEvents } from "@/lib/browserCapture";
import { DEAD_SESSION_REAP_MS, DisplayWatch, displayProblems, lookInMachine, reapWhenDead } from "@/lib/browserDisplay";
import { logger } from "@/lib/log";
import { SCREEN_DENSITY } from "@/lib/browserMachine";
import { attachPlaywright, type PwDriver } from "@/lib/browserPlaywright";
import { BrowserError, BrowserSessions, type PageLike } from "@/lib/browserSessions";
import { MB } from "@/lib/browserDownloads";
import { PROFILE_NAME_MESSAGE, isProfileName, loadProfile, saveProfile } from "@/lib/browserProfiles";
import { createKeyDriver } from "@/lib/browserKeys";
import { profileIO, wireDownloads, type ProfileIO } from "@/lib/browserWiring";

const NAV_TIMEOUT_MS = 30_000;

/** A navigation that another navigation or a redirect replaced: the page moved on, so nobody should be told the address failed. */
export const isSupersededNavigation = (message: string): boolean => /ERR_ABORTED|Navigation.*(interrupted|superseded)|frame was detached/i.test(message);

/** The most text one paste or copy carries (the viewer socket's own cap, kept here so the page reader cannot exceed it). */
const CLIP_MAX_CHARS = 16_000;
const SELECTION_SCRIPT = `(() => {
  const a = document.activeElement;
  if (a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && a.type !== "password"))) {
    try { const from = a.selectionStart, to = a.selectionEnd; if (from !== null && to !== null && from !== to) return { text: String(a.value).slice(from, to), editable: !a.readOnly && !a.disabled }; } catch (e) {}
    return { text: "", editable: false };
  }
  if (a && a.tagName === "INPUT") return { text: "", editable: false };
  const sel = window.getSelection();
  return { text: sel ? String(sel) : "", editable: !!(a && a.isContentEditable) };
})()`;

/** Wraps a puppeteer page in the few calls the session rules use. Fixed scripts only: nothing from a caller runs in the page. */
export function pageAdapter(first: Page, machine?: string, sessionId?: string, prepare?: (page: Page) => Promise<void>, pw?: PwDriver): PageLike {
  // The tab being shown. A new tab or popup (a sign-in window, a target=_blank link) opens at the whole screen's size, wider than the capture region, so it is adopted
  // at once: the pane's viewport, the person's input and keys, and back to its opener when it closes.
  let page = first;
  const tabs: Page[] = [first];
  let pane: { width: number; height: number } | null = null;
  const size = async (p: Page): Promise<void> => { if (pane !== null) await p.setViewport({ ...pane, deviceScaleFactor: SCREEN_DENSITY }).catch(() => undefined); };
  // The toolbar's loading light: a main-frame navigation starts it; load, a failed navigation or 30 s ends it.
  let loading = false; let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  const setLoading = (on: boolean): void => { loading = on; if (loadingTimer !== undefined) clearTimeout(loadingTimer); if (on) loadingTimer = setTimeout(() => { loading = false; }, NAV_TIMEOUT_MS); };
  const follow = (p: Page): void => {
    p.on("request", (request) => { if (request.isNavigationRequest() && request.frame() === p.mainFrame() && p === page) setLoading(true); });
    p.on("load", () => { if (p === page) setLoading(false); });
    p.on("requestfailed", (request) => { if (request.isNavigationRequest() && request.frame() === p.mainFrame() && p === page) setLoading(false); });
    p.on("close", () => {
      const at = tabs.indexOf(p); if (at < 0) return;
      tabs.splice(at, 1);
      if (page !== p) return;
      page = tabs.at(-1) ?? p; setLoading(false);
      void size(page).then(() => page.bringToFront()).catch(() => undefined);
    });
  };
  const adopt = async (child: Page): Promise<void> => {
    tabs.push(child); page = child; follow(child); setLoading(false);
    await Promise.all([prepare?.(child).catch(() => undefined), size(child)]);
    await size(child); await child.bringToFront().catch(() => undefined);
  };
  // The agent's actions run on Playwright: before each, it is pointed at the tab the viewer shows (matched by Chromium's target id).
  const targets = new WeakMap<Page, string>();
  const driver = async (): Promise<PwDriver> => {
    if (pw === undefined) throw new Error("the agent's actions are not attached");
    let id = targets.get(page);
    if (id === undefined) { const client = await page.createCDPSession(); try { id = ((await client.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } }).targetInfo.targetId; targets.set(page, id); } finally { await client.detach().catch(() => undefined); } }
    await pw.focus(id);
    return pw;
  };
  follow(first);
  // A link with target=_blank opens with no opener (so no popup event): every new page target is a tab to follow.
  first.browser().on("targetcreated", (target) => { if (target.type() !== "page") return; void target.page().then((child) => { if (child !== null && !tabs.includes(child)) return adopt(child); return undefined; }).catch(() => undefined); });
  return {
    async back() { await page.goBack({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => undefined); },
    async forward() { await page.goForward({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => undefined); },
    async reload() { await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => undefined); },
    async stop() { const client = await page.createCDPSession(); try { await client.send("Page.stopLoading"); } finally { await client.detach().catch(() => undefined); } setLoading(false); },
    // The window is the viewer's pane in CSS pixels at the browser's own density (SCREEN_DENSITY): the capture grabs this region of the real screen at that many real pixels.
    async resize(width, height) { pane = viewportFor(width, height); await size(page); },
    async readout() {
      const client = await page.createCDPSession();
      try {
        const history = (await client.send("Page.getNavigationHistory")) as { currentIndex: number; entries: unknown[] };
        return { loading, canBack: history.currentIndex > 0, canForward: history.currentIndex < history.entries.length - 1, title: await page.title().catch(() => "") };
      } finally { await client.detach().catch(() => undefined); }
    },
    frameUrls: () => page.frames().map((frame) => frame.url()),
    async hasSelector(selector) { return (await page.$(selector)) !== null; },
    async goto(url) {
      let response: Awaited<ReturnType<Page["goto"]>> = null;
      try { response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }); }
      catch (error) { if (!(error instanceof Error) || !isSupersededNavigation(error.message)) throw error; }
      // A refused or unreachable site leaves Chromium on its own error page instead of throwing.
      if (page.url().startsWith("chrome-error:")) throw new Error("the site could not be reached through this session's route and site lists");
      return { status: response?.status() ?? 0, url: page.url() };
    },
    url: () => page.url(),
    title: () => page.title(),
    async snapshotText() { return (await driver()).snapshot(); },
    innerText: async () => String(await page.evaluate("document.body ? document.body.innerText : ''")),
    async screenshotPng() { return await page.screenshot({ type: "png" }); },
    async click(ref) { const d = await driver(); await d.click(ref); },
    async type(ref, text, submit) { const d = await driver(); await d.type(ref, text, submit); },
    async select(ref, value) { const d = await driver(); await d.select(ref, value); },
    async describe(ref) { const d = await driver(); return d.describe(ref); },
    async press(key) { const d = await driver(); await d.press(key); },
    async scroll(dy) { const d = await driver(); await d.scroll(dy); },
    close: () => page.close(),
    ...(machine === undefined ? {} : { startCapture: (events: CaptureEvents) => { const capture = new BrowserCapture(machine, captureSize(4000, 4000), events); const dead = sessionId === undefined ? undefined : displayProblems().find((p) => p.id === sessionId); if (dead !== undefined) { events.gone(dead.why); return capture; } capture.start(); if (sessionId !== undefined) { const set = captureSets.get(sessionId) ?? new Set(); const entry = { capture, events }; set.add(entry); captureSets.set(sessionId, set); capture.onStop = () => { set.delete(entry); }; } return capture; } }),
    async pointer(e) {
      // A press, a release and a wheel turn happen where the pointer is: put it there first, so a click never lands on a stale spot.
      if (e.type === "move") await page.mouse.move(e.x, e.y);
      else if (e.type === "down") { await page.mouse.move(e.x, e.y); await page.mouse.down({ button: e.button ?? "left" }); }
      else if (e.type === "up") { await page.mouse.move(e.x, e.y); await page.mouse.up({ button: e.button ?? "left" }); }
      else { await page.mouse.move(e.x, e.y); await page.mouse.wheel({ deltaY: e.dy ?? 0 }); }
    },
    async insertText(text) { await page.keyboard.sendCharacter(text); },
    async selectedText(cut) {
      // A fixed script: nothing from a caller runs in the page. A password field is never read; a selection inside a field is that field's own.
      const read = (await page.evaluate(SELECTION_SCRIPT)) as { text?: unknown; editable?: unknown } | null;
      const text = typeof read?.text === "string" ? read.text.slice(0, CLIP_MAX_CHARS) : "";
      const editable = read?.editable === true;
      if (cut && editable && text !== "") await page.keyboard.press("Backspace");
      return { text, editable };
    },
    key: createKeyDriver({ down: (k, o) => page.keyboard.down(k as never, o), up: (k) => page.keyboard.up(k as never), sendCharacter: (t) => page.keyboard.sendCharacter(t) }),
  };
}

export interface CreateSession {
  id: string;
  driver: "agent" | "person";
  egress?: string;
  allow_hosts?: string[];
  deny_hosts?: string[];
  confirm?: "none" | "all-actions" | "mutating";
  /** Keep downloads in a quarantine inside the session (off by default). */
  downloads?: boolean;
  /** A saved sign-in state to start from and save to at close (BROWSER-07). */
  profile?: string;
  keyName?: string | null;
  /** Wall-clock budget for act calls, in minutes; null means no limit. */
  max_minutes?: number;
  /** Act-call budget; null means no limit. */
  max_actions?: number;
  /** Whether this session keeps page history (default: yes for people, no for agents). */
  history?: boolean;
}

/** Rule V1: an agent never opens live video, so these hosts (and their subdomains) are denied on agent sessions. facebook.com/watch is not hostable as a domain, so it is not listed. */
export const LIVE_VIDEO_DENY_HOSTS: string[] = [
  "youtube.com", "youtu.be", "youtube-nocookie.com", "googlevideo.com", "ytimg.com",
  "twitch.tv", "ttvnw.net", "jtvnw.net", "kick.com", "vimeo.com", "vimeocdn.com",
  "dailymotion.com", "dmcdn.net", "tiktok.com", "tiktokcdn.com", "periscope.tv",
  "rumble.com", "odysee.com", "bitchute.com", "invidio.us", "piped.video",
  "yewtu.be", "inv.nadeko.net", "kavin.rocks",
];

/** The captures of each session, so a dead screen can tell every viewer at once (BROWSER-22). */
const captureSets = new Map<string, Set<{ capture: BrowserCapture; events: CaptureEvents }>>();
const displayWatches = new Map<string, DisplayWatch>();
const reapers = new Map<string, { cancel(): void }>();
const opened = new Map<string, { close(): Promise<void>; browser: Browser; pw?: PwDriver }>();
export const browserSessions = new BrowserSessions();

/** Whose address history a session uses: its saved sign-in's, or (with none) its own for as long as it lives. */
export const historyOwner = (id: string): string => { const profile = browserSessions.view(id).profile; return profile ? `profile:${profile}` : `session:${id}`; };

/** When each session was last used by a person's input or an agent's call. A session nobody uses for stack.browser.idle_minutes is closed, so a forgotten tab never holds a machine. */
const lastUsed = new Map<string, number>();
browserSessions.onActivity = (id) => { lastUsed.set(id, Date.now()); };
export const idleSessions = (used: ReadonlyMap<string, number>, now: number, idleMs: number): string[] => [...used].filter(([, at]) => now - at > idleMs).map(([id]) => id);
let reaper: ReturnType<typeof setInterval> | undefined;
function ensureReaper(): void {
  if (reaper !== undefined) return;
  reaper = setInterval(() => {
    const idleMs = Math.max(1, Number(settingValues()["stack.browser.idle_minutes"] ?? 10)) * 60_000;
    for (const id of idleSessions(lastUsed, Date.now(), idleMs)) { lastUsed.delete(id); void closeBrowserSession(id).catch(() => undefined); }
  }, 30_000);
  reaper.unref?.();
}

const GB = 1024 ** 3;

/**
 * Memory admission: a session's machine may use its whole limit and the runtime does not hand freed memory back, so the session starts only
 * when that much is available now on top of what the watchdog keeps in reserve. Unknown memory (no sample yet) does not block.
 */
export function browserAdmission(memoryGb: number, memory: { available_bytes: number } | null, reserveBytes: number): BrowserError | null {
  if (memory === null) return null;
  if (memory.available_bytes >= memoryGb * GB + reserveBytes) return null;
  return new BrowserError("no_room", `There is not enough free memory for a browser session (it needs ${memoryGb} GB). Close a session, or wait for the picture or video job to finish.`, 503);
}

/** Refusals that come before any machine starts. */
/** Sessions being started right now, so two starts at once cannot both pass the limit before either is listed. */
const starting = new Set<string>();
function preflight(): void {
  const values = settingValues();
  if (values["stack.browser.enabled"] !== true) throw new BrowserError("bad_request", "The hosted browser is switched off. Turn it on in Settings, Browser.", 503);
  if (platform() !== "darwin") throw new BrowserError("bad_request", "The hosted browser needs Apple's container tool, which this computer does not have.", 503);
  const report = memoryWatchdog().report();
  const refusal = browserAdmission(Number(values["stack.browser.memory_gb"] ?? 2), report.memory, report.watchdog.reserve_bytes);
  if (refusal !== null) throw refusal;
  const max = Number(values["stack.browser.max_sessions"] ?? 1);
  if ((() => { const listed = browserService(dataDir).list(); return listed.length + [...starting].filter((id) => !listed.some((one) => one.id === id)).length; })() >= max) throw new BrowserError("bad_request", `${max === 1 ? "One browser session is" : `${max} browser sessions are`} already open and the limit is ${max}. Close one or raise the limit in Settings.`, 409);
}

/** Open sessions' profiles: one open session per profile. */
const profileOwners = new Map<string, string>();
const profileIOs = new Map<string, ProfileIO>();

export async function createBrowserSession(req: CreateSession): Promise<{ id: string }> {
  preflight();
  starting.add(req.id);
  try { return await createChecked(req); } finally { starting.delete(req.id); }
}

async function createChecked(req: CreateSession): Promise<{ id: string }> {
  if (req.profile !== undefined) {
    if (!isProfileName(req.profile)) throw new BrowserError("bad_request", PROFILE_NAME_MESSAGE, 422);
    if (req.driver === "agent" && (req.allow_hosts ?? []).length === 0) throw new BrowserError("bad_request", "An agent session with a profile must list the sites it may open (allow_hosts), so a page cannot send a signed-in agent somewhere else.", 422);
    if (profileOwners.has(req.profile)) throw new BrowserError("profile_in_use", "Another session has this profile open. Close it first.", 409);
    profileOwners.set(req.profile, req.id);
  }
  try { return await startBrowserSession(req); } catch (error) { if (req.profile !== undefined && profileOwners.get(req.profile) === req.id) profileOwners.delete(req.profile); throw error; }
}

async function startBrowserSession(req: CreateSession): Promise<{ id: string }> {
  const values = settingValues();
  const service = browserService(dataDir);
  await startRelay();
  await service.start({
    id: req.id,
    ...(req.egress === undefined ? {} : { egress: req.egress }),
    memoryGb: Number(values["stack.browser.memory_gb"] ?? 2),
    ...(req.allow_hosts === undefined ? {} : { allowHosts: req.allow_hosts }),
    // Rule V1: agents never open live video, so the live-video hosts are always denied on top of the caller's list.
    ...(req.driver === "agent" ? { denyHosts: [...new Set([...(req.deny_hosts ?? []), ...LIVE_VIDEO_DENY_HOSTS])] } : req.deny_hosts === undefined ? {} : { denyHosts: req.deny_hosts }),
  });
  try {
    const proxy = service.proxyFor(req.id);
    const session = await openBrowser(service.get(req.id).machine, `${proxy.host}:${proxy.port}`);
    const entry: { close(): Promise<void>; browser: Browser; pw?: PwDriver } = session;
    opened.set(req.id, entry);
    const page = await openPage(session.browser, proxy.password);
    const pw = await attachPlaywright(session.cdpUrl);
    entry.pw = pw;
    const downloads = await wireDownloads(session.browser, service.get(req.id).machine, req.downloads === true, Number(values["stack.browser.download_mb"] ?? 200) * MB);
    if (req.profile !== undefined) {
      const state = loadProfile(req.profile);
      const io = await profileIO(session.browser, page, state);
      if (state !== null) await io.importState(state);
      profileIOs.set(req.id, io);
    }
    browserSessions.add(req.id, pageAdapter(page, service.get(req.id).machine, req.id, async (extra) => { await preparePage(session.browser, extra, proxy.password); }, pw), { confirm: req.confirm ?? (req.driver === "agent" && req.profile === undefined ? "mutating" : "none"), egress: req.egress ?? null, downloads, profile: req.profile ?? null, keyName: req.keyName ?? null, maxMinutes: req.max_minutes ?? null, maxActions: req.max_actions ?? null, history: req.history ?? (req.driver !== "agent") });
    const machineName = service.get(req.id).machine;
    const watch = new DisplayWatch(req.id, () => lookInMachine(machineName), {
      log: (entry) => logger.appendLine(JSON.stringify(entry)),
      dead: (why) => { for (const c of captureSets.get(req.id) ?? []) { void c.capture.suspend(); c.events.gone(why); } reapers.get(req.id)?.cancel(); reapers.set(req.id, reapWhenDead(DEAD_SESSION_REAP_MS, () => closeBrowserSession(req.id))); },
      recovered: () => { reapers.get(req.id)?.cancel(); reapers.delete(req.id); for (const c of captureSets.get(req.id) ?? []) c.capture.revive(); },
    });
    displayWatches.set(req.id, watch); watch.start();
    lastUsed.set(req.id, Date.now()); ensureReaper();
  } catch (error) {
    await opened.get(req.id)?.pw?.close().catch(() => undefined);
    await opened.get(req.id)?.close().catch(() => undefined);
    opened.delete(req.id); profileIOs.delete(req.id);
    await browserSessions.close(req.id).catch(() => undefined);
    await service.stop(req.id).catch(() => undefined);
    throw error;
  }
  return { id: req.id };
}

/** Writes a session's sign-in state to its profile row. Best effort: a dead browser keeps the last saved state. */
export async function saveBrowserProfile(id: string): Promise<{ saved: boolean; droppedLocal: boolean } | null> {
  const io = profileIOs.get(id);
  const profile = profileOf(id);
  if (!io || profile === null) return null;
  try { return saveProfile(profile, await io.exportState()); } catch { return null; }
}
const profileOf = (id: string): string | null => { for (const [name, owner] of profileOwners) if (owner === id) return name; return null; };
/** Profiles with a session open right now. */
export const openProfiles = (): string[] => [...profileOwners.keys()];

export async function closeBrowserSession(id: string): Promise<void> {
  await saveBrowserProfile(id);
  for (const [name, owner] of profileOwners) if (owner === id) profileOwners.delete(name);
  profileIOs.delete(id);
  lastUsed.delete(id);
  displayWatches.get(id)?.stop(); displayWatches.delete(id); captureSets.delete(id); reapers.get(id)?.cancel(); reapers.delete(id);
  await browserSessions.close(id);
  await opened.get(id)?.pw?.close().catch(() => undefined);
  await opened.get(id)?.close().catch(() => undefined);
  opened.delete(id);
  await browserService(dataDir).stop(id).catch(() => undefined);
}

/** Tests only: the Chromium of an open session, so a real-machine test can plant and read state the agent API cannot. */
/** How many viewers of a session still hold a capture (test seam). */
export const captureViewersForTests = (id: string): number => captureSets.get(id)?.size ?? 0;
export const openedBrowserForTests = (id: string): Browser | undefined => opened.get(id)?.browser;
