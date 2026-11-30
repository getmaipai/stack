// BROWSER-03d: puts the pieces together for the routes. BrowserService owns machines, browserDriver the Chromium link,
// BrowserSessions the agent rules. Nothing here talks HTTP.
import { platform } from "node:os";
import type { Browser, Page } from "puppeteer-core";
import { startRelay } from "@/egress/relay";
import { settingValues } from "@/settings";
import { memoryWatchdog } from "@/lib/memoryWatchdog";
import { dataDir } from "@/lib/paths";
import { browserService } from "@/lib/browserService";
import { openBrowser, openPage } from "@/lib/browserDriver";
import { startAudioCapture } from "@/lib/browserAudio";
import { OffsetFilter } from "@/lib/captureClock";
import { QualityGovernor } from "@/lib/screencastQuality";
import { BrowserError, BrowserSessions, type PageLike } from "@/lib/browserSessions";
import type { AxNode } from "@/lib/browserSnapshot";
import { MB } from "@/lib/browserDownloads";
import { PROFILE_NAME_MESSAGE, isProfileName, loadProfile, saveProfile } from "@/lib/browserProfiles";
import { profileIO, wireDownloads, type ProfileIO } from "@/lib/browserWiring";

const NAV_TIMEOUT_MS = 30_000;

/** A navigation that another navigation or a redirect replaced: the page moved on, so nobody should be told the address failed. */
export const isSupersededNavigation = (message: string): boolean => /ERR_ABORTED|Navigation.*(interrupted|superseded)|frame was detached/i.test(message);

/** Wraps a puppeteer page in the few calls the session rules use. Fixed scripts only: nothing from a caller runs in the page. */
export function pageAdapter(page: Page, machine?: string): PageLike {
  const node = async (backendNodeId: number) => {
    const client = await page.createCDPSession();
    try {
      await client.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);
      const { model } = await client.send("DOM.getBoxModel", { backendNodeId });
      const [x1, y1, x2, y2, x3, y3, x4, y4] = model.content;
      return { client, x: (x1! + x2! + x3! + x4!) / 4, y: (y1! + y2! + y3! + y4!) / 4 };
    } catch (error) { await client.detach().catch(() => undefined); throw error; }
  };
  // The toolbar's loading light: a main-frame navigation starts it; load, a failed navigation or 30 s ends it.
  let loading = false; let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  const setLoading = (on: boolean): void => { loading = on; if (loadingTimer !== undefined) clearTimeout(loadingTimer); if (on) loadingTimer = setTimeout(() => { loading = false; }, NAV_TIMEOUT_MS); };
  page.on("request", (request) => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) setLoading(true); });
  page.on("load", () => setLoading(false));
  page.on("requestfailed", (request) => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) setLoading(false); });
  return {
    async back() { await page.goBack({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => undefined); },
    async forward() { await page.goForward({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => undefined); },
    async reload() { await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => undefined); },
    async stop() { const client = await page.createCDPSession(); try { await client.send("Page.stopLoading"); } finally { await client.detach().catch(() => undefined); } setLoading(false); },
    // The window is the viewer's pane in CSS pixels; the scale (1 to 2) is the viewer's screen density, so the picture is as sharp as the screen.
    // The window is the viewer's pane in CSS pixels. The density is the browser's own (1.25, set at launch: at 1.5 a large pane cost the guest so much rendering that the screencast fell to 26 pictures a second, under the 30 the video needs): the screencast ignores a page's override, so a per-viewer scale cannot work.
    async resize(width, height) {
      await page.setViewport({ width: Math.round(Math.max(320, Math.min(1600, width))), height: Math.round(Math.max(240, Math.min(1066, height))), deviceScaleFactor: 1.25 });
    },
    async readout() {
      const client = await page.createCDPSession();
      try {
        const history = (await client.send("Page.getNavigationHistory")) as { currentIndex: number; entries: unknown[] };
        return { loading, canBack: history.currentIndex > 0, canForward: history.currentIndex < history.entries.length - 1, title: await page.title().catch(() => "") };
      } finally { await client.detach().catch(() => undefined); }
    },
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
    async axTree() { return (await page.accessibility.snapshot({ interestingOnly: false })) as AxNode | null; },
    innerText: async () => String(await page.evaluate("document.body ? document.body.innerText : ''")),
    async screenshotPng() { return await page.screenshot({ type: "png" }); },
    async click(backendNodeId) { const at = await node(backendNodeId); try { await page.mouse.click(at.x, at.y); } finally { await at.client.detach().catch(() => undefined); } },
    async type(backendNodeId, text, submit) {
      const at = await node(backendNodeId);
      try { await page.mouse.click(at.x, at.y); await page.keyboard.type(text); if (submit) await page.keyboard.press("Enter"); } finally { await at.client.detach().catch(() => undefined); }
    },
    async select(backendNodeId, value) {
      const client = await page.createCDPSession();
      try {
        const { object } = await client.send("DOM.resolveNode", { backendNodeId });
        if (object.objectId === undefined) throw new Error("The element is gone");
        await client.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(v){ this.value = v; this.dispatchEvent(new Event('input',{bubbles:true})); this.dispatchEvent(new Event('change',{bubbles:true})); }", arguments: [{ value }] });
      } finally { await client.detach().catch(() => undefined); }
    },
    async press(key) { await page.keyboard.press(key as never); },
    async scroll(dy) { await page.mouse.wheel({ deltaY: dy }); },
    close: () => page.close(),
    async startScreencast(onFrame, videoOn) {
      const client = await page.createCDPSession();
      const governor = new QualityGovernor();
      const captured = new OffsetFilter(); // the guest's frame times, placed on this clock (its own clock is not ours)
      let bytes = 0;
      const start = (quality: number) => client.send("Page.startScreencast", { format: "jpeg", quality, maxWidth: 2400, maxHeight: 1600, everyNthFrame: 1 });
      // Ack at once so the browser keeps sending; only the newest frame is handed on, so a slow viewer sees old frames dropped, not queued.
      client.on("Page.screencastFrame", (frame) => {
        void client.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
        const jpeg = Buffer.from(frame.data, "base64");
        bytes += jpeg.length;
        const arrived = Date.now();
        const frameTime = typeof frame.metadata.timestamp === "number" ? frame.metadata.timestamp * 1000 : null;
        if (frameTime !== null) captured.observe(frameTime, arrived);
        onFrame(jpeg, frame.metadata.deviceWidth, frame.metadata.deviceHeight, frameTime === null ? arrived : captured.map(frameTime));
      });
      await start(governor.quality);
      // BROWSER-15: heavy moving pictures step the quality down, still pages climb back to sharp.
      const timer = setInterval(() => { const next = governor.sample(videoOn?.() === true ? 0 : bytes); bytes = 0; if (next !== null) void client.send("Page.stopScreencast").catch(() => undefined).then(() => start(next)).catch(() => undefined); }, 1000);
      return async () => { clearInterval(timer); await client.send("Page.stopScreencast").catch(() => undefined); await client.detach().catch(() => undefined); };
    },
    ...(machine === undefined ? {} : { startAudio: (onFrame: (frame: Uint8Array) => void, onEnd: () => void) => startAudioCapture(machine, onFrame, onEnd) }),
    async pointer(e) {
      // A press, a release and a wheel turn happen where the pointer is: put it there first, so a click never lands on a stale spot.
      if (e.type === "move") await page.mouse.move(e.x, e.y);
      else if (e.type === "down") { await page.mouse.move(e.x, e.y); await page.mouse.down({ button: e.button ?? "left" }); }
      else if (e.type === "up") { await page.mouse.move(e.x, e.y); await page.mouse.up({ button: e.button ?? "left" }); }
      else { await page.mouse.move(e.x, e.y); await page.mouse.wheel({ deltaY: e.dy ?? 0 }); }
    },
    async key(e) {
      if (e.type === "char") await page.keyboard.sendCharacter(e.text ?? e.key);
      else if (e.type === "down") await page.keyboard.down(e.key as never, e.text === undefined ? undefined : { text: e.text });
      else await page.keyboard.up(e.key as never);
    },
  };
}

export interface CreateSession {
  id: string;
  driver: "agent" | "person";
  egress?: string;
  allow_hosts?: string[];
  deny_hosts?: string[];
  confirm?: "none" | "all-actions";
  /** Keep downloads in a quarantine inside the session (off by default). */
  downloads?: boolean;
  /** A saved sign-in state to start from and save to at close (BROWSER-07). */
  profile?: string;
}

const opened = new Map<string, { close(): Promise<void>; browser: Browser }>();
export const browserSessions = new BrowserSessions();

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
function preflight(): void {
  const values = settingValues();
  if (values["stack.browser.enabled"] !== true) throw new BrowserError("bad_request", "The hosted browser is switched off. Turn it on in Settings, Browser.", 503);
  if (platform() !== "darwin") throw new BrowserError("bad_request", "The hosted browser needs Apple's container tool, which this computer does not have.", 503);
  const report = memoryWatchdog().report();
  const refusal = browserAdmission(Number(values["stack.browser.memory_gb"] ?? 2), report.memory, report.watchdog.reserve_bytes);
  if (refusal !== null) throw refusal;
  const max = Number(values["stack.browser.max_sessions"] ?? 1);
  if (browserService(dataDir).list().length >= max) throw new BrowserError("bad_request", `${max === 1 ? "One browser session is" : `${max} browser sessions are`} already open and the limit is ${max}. Close one or raise the limit in Settings.`, 409);
}

/** Open sessions' profiles: one open session per profile. */
const profileOwners = new Map<string, string>();
const profileIOs = new Map<string, ProfileIO>();

export async function createBrowserSession(req: CreateSession): Promise<{ id: string }> {
  preflight();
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
    ...(req.deny_hosts === undefined ? {} : { denyHosts: req.deny_hosts }),
  });
  try {
    const proxy = service.proxyFor(req.id);
    const session = await openBrowser(service.get(req.id).machine, `${proxy.host}:${proxy.port}`);
    const page = await openPage(session.browser, proxy.password);
    opened.set(req.id, session);
    const downloads = await wireDownloads(session.browser, service.get(req.id).machine, req.downloads === true, Number(values["stack.browser.download_mb"] ?? 200) * MB);
    if (req.profile !== undefined) {
      const state = loadProfile(req.profile);
      const io = await profileIO(session.browser, page, state);
      if (state !== null) await io.importState(state);
      profileIOs.set(req.id, io);
    }
    browserSessions.add(req.id, pageAdapter(page, service.get(req.id).machine), { confirm: req.confirm ?? "none", egress: req.egress ?? null, downloads, profile: req.profile ?? null });
    lastUsed.set(req.id, Date.now()); ensureReaper();
  } catch (error) {
    await opened.get(req.id)?.close().catch(() => undefined);
    opened.delete(req.id); profileIOs.delete(req.id);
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
  await browserSessions.close(id);
  await opened.get(id)?.close().catch(() => undefined);
  opened.delete(id);
  await browserService(dataDir).stop(id).catch(() => undefined);
}

/** Tests only: the Chromium of an open session, so a real-machine test can plant and read state the agent API cannot. */
export const openedBrowserForTests = (id: string): Browser | undefined => opened.get(id)?.browser;
