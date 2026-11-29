// BROWSER-05 and BROWSER-07: the Chromium side of downloads and profiles, over the debugging pipe. Fixed protocol calls only:
// nothing a caller sends runs in a page, and nothing here opens, parses or runs a downloaded file.
import type { Browser, Page } from "puppeteer-core";
import { QUARANTINE_DIR, Quarantine, isDownloadId } from "@/lib/browserDownloads";
import type { DownloadAccess } from "@/lib/browserSessions";
import type { ProfileState } from "@/lib/browserProfiles";

const CONTAINER_BIN = (): string => process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";

/** Runs one fixed command in the machine as the unprivileged user (never root: root could undo the network lock). */
async function exec(machine: string, argv: string[]): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn([CONTAINER_BIN(), "exec", "--user", "agent", machine, ...argv], { stdout: "pipe", stderr: "ignore" });
  const stdout = await new Response(child.stdout).text();
  return { code: await child.exited, stdout };
}

const pathOf = (id: string): string => { if (!isDownloadId(id)) throw new Error("bad download id"); return `${QUARANTINE_DIR}/${id}`; };

/**
 * Switches Chromium's downloads on (into the quarantine folder, files named by an opaque id) or off, and returns the session's
 * quarantine. Off is Chromium's own `deny`, so a page that starts a download gets nothing.
 */
export async function wireDownloads(browser: Browser, machine: string, enabled: boolean, capBytes: number): Promise<DownloadAccess | null> {
  const client = await browser.target().createCDPSession();
  if (!enabled) { await client.send("Browser.setDownloadBehavior", { behavior: "deny" }); return null; }
  const quarantine = new Quarantine({
    async cancel(id: string) {
      await client.send("Browser.cancelDownload", { guid: id }).catch(() => undefined);
      await exec(machine, ["rm", "-f", pathOf(id)]).catch(() => undefined);
    },
    async hash(id: string) {
      const out = await exec(machine, ["sha256sum", pathOf(id)]).catch(() => null);
      const hex = out?.code === 0 ? out.stdout.trim().split(/\s+/)[0] : undefined;
      return hex !== undefined && /^[0-9a-f]{64}$/.test(hex) ? hex : null;
    },
  }, capBytes);
  await client.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: QUARANTINE_DIR, eventsEnabled: true });
  client.on("Browser.downloadWillBegin", (e) => { void quarantine.begin(e.guid, e.suggestedFilename); });
  client.on("Browser.downloadProgress", (e) => { void quarantine.progress(e.guid, e.receivedBytes, e.totalBytes, e.state); });
  return {
    quarantine,
    // The bytes go from `cat` straight to the caller's save; the Stack does not look at them.
    read(id: string) {
      const child = Bun.spawn([CONTAINER_BIN(), "exec", "--user", "agent", machine, "cat", pathOf(id)], { stdout: "pipe", stderr: "ignore" });
      return child.stdout as unknown as ReadableStream<Uint8Array>;
    },
  };
}

export interface ProfileIO {
  exportState(): Promise<ProfileState>;
  importState(state: ProfileState): Promise<void>;
}

type CdpCookie = { name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; session: boolean; expires: number; sameSite?: string; priority?: string };

/** The few cookie fields CDP's setCookies takes back; a session cookie carries no expiry. */
const forImport = (c: Record<string, unknown>): Record<string, unknown> => {
  const cookie = c as unknown as CdpCookie;
  return { name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly, ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }), ...(cookie.priority === undefined ? {} : { priority: cookie.priority }), ...(!cookie.session && cookie.expires > 0 ? { expires: cookie.expires } : {}) };
};

/** One origin's localStorage is put back when a page of that origin starts, only for keys the page has not set itself. */
const restoreScript = (local: Record<string, Record<string, string>>): string =>
  `(m=>{try{const i=m[location.origin];if(!i)return;for(const k in i)if(localStorage.getItem(k)===null)localStorage.setItem(k,i[k]);}catch(e){}})(${JSON.stringify(local)})`;

/**
 * Reads and writes a session's sign-in state: cookies through the browser's storage domain, localStorage of each site the page
 * loaded (taken at load and kept current by the storage events). Nothing from the machine's disk is read.
 */
export async function profileIO(browser: Browser, page: Page, initial: ProfileState | null): Promise<ProfileIO> {
  const browserClient = await browser.target().createCDPSession();
  const pageClient = await page.createCDPSession();
  const local: Record<string, Record<string, string>> = { ...(initial?.local ?? {}) };
  await pageClient.send("DOMStorage.enable").catch(() => undefined);
  const snapshotOrigin = async (): Promise<void> => {
    let origin = "";
    try { origin = new URL(page.url()).origin; } catch { return; }
    if (!origin.startsWith("http")) return;
    const got = (await pageClient.send("DOMStorage.getDOMStorageItems", { storageId: { securityOrigin: origin, isLocalStorage: true } }).catch(() => null)) as { entries: string[][] } | null;
    if (got) local[origin] = Object.fromEntries(got.entries.map(([k, v]) => [k!, v!]));
  };
  page.on("load", () => { void snapshotOrigin(); });
  type StorageEvent = { storageId: { securityOrigin?: string; isLocalStorage: boolean }; key?: string; newValue?: string };
  const mutate = (e: StorageEvent, apply: (items: Record<string, string>) => void) => { if (e.storageId.isLocalStorage && e.storageId.securityOrigin !== undefined) apply((local[e.storageId.securityOrigin] ??= {})); };
  pageClient.on("DOMStorage.domStorageItemAdded", (e: StorageEvent) => mutate(e, (items) => { items[e.key!] = e.newValue!; }));
  pageClient.on("DOMStorage.domStorageItemUpdated", (e: StorageEvent) => mutate(e, (items) => { items[e.key!] = e.newValue!; }));
  pageClient.on("DOMStorage.domStorageItemRemoved", (e: StorageEvent) => mutate(e, (items) => { delete items[e.key!]; }));
  pageClient.on("DOMStorage.domStorageItemsCleared", (e: StorageEvent) => mutate(e, (items) => { for (const k of Object.keys(items)) delete items[k]; }));
  return {
    async exportState() {
      await snapshotOrigin();
      const { cookies } = (await browserClient.send("Storage.getCookies")) as unknown as { cookies: Array<Record<string, unknown>> };
      return { v: 1, cookies: cookies.map(forImport), local: Object.fromEntries(Object.entries(local).filter(([, items]) => Object.keys(items).length > 0)) };
    },
    async importState(state) {
      if (state.cookies.length > 0) await browserClient.send("Storage.setCookies", { cookies: state.cookies.map(forImport) as never });
      if (Object.keys(state.local).length > 0) await page.evaluateOnNewDocument(restoreScript(state.local));
    },
  };
}
