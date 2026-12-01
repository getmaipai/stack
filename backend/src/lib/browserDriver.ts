// BROWSER-03a: drives Chromium inside a browser machine. Chromium is started with its debugging pipe (no port),
// carried over `container exec`: fd 3 is the exec's stdin and fd 4 its stdout, messages are JSON ending in a NUL byte.
// puppeteer-core speaks the protocol over a custom transport (verified under Bun 2026-11-28).
import puppeteer, { type Browser, type ConnectionTransport, type Page } from "puppeteer-core";
import { SCREEN_DISPLAY, SCREEN_HEIGHT, SCREEN_WIDTH, chromiumArgs } from "@/lib/browserMachine";
import { QUARANTINE_DIR } from "@/lib/browserDownloads";
import { soundServerCommand } from "@/lib/browserAudio";
import { XVFB_LOG, runningTest } from "@/lib/browserDisplay";
import { CdpMux, serveMux } from "@/lib/cdpMux";

const CONTAINER_BIN = (): string => process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";

/** Splits a byte stream into the NUL-ended messages the debugging pipe uses. Keeps a partial message until its NUL arrives. */
export class NulFrames {
  private buffer = "";
  private readonly decoder = new TextDecoder();
  push(chunk: Uint8Array): string[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const out: string[] = [];
    for (let at = this.buffer.indexOf("\0"); at >= 0; at = this.buffer.indexOf("\0")) {
      const message = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (message.length > 0) out.push(message);
    }
    return out;
  }
}

const SOCKET = `/tmp/.X11-unix/X${SCREEN_DISPLAY.slice(1)}`;
/** The virtual screen the browser is drawn on and the capture grabs (BROWSER-19): 24-bit colour, no network listener, up before Chromium starts. */
export const screenCommand = (): string =>
  `{ ${runningTest("Xvfb")} || rm -f /tmp/.X99-lock ${SOCKET}; ${runningTest("Xvfb")} || (Xvfb ${SCREEN_DISPLAY} -screen 0 ${SCREEN_WIDTH}x${SCREEN_HEIGHT}x24 -nolisten tcp -ac >>${XVFB_LOG} 2>&1 &); for i in $(seq 1 40); do [ -S ${SOCKET} ] && ${runningTest("Xvfb")} && break; sleep 0.25; done; [ -S ${SOCKET} ] && ${runningTest("Xvfb")}; } && export DISPLAY=${SCREEN_DISPLAY}`;

/** The shell line run inside the machine: the sound server and the screen, then Chromium with fd 3 from stdin and fd 4 to stdout, its own logging moved to stderr. */
export function chromiumCommand(proxy: string): string {
  const flags = chromiumArgs({ proxy }).map((flag) => `'${flag.replaceAll("'", "'\\''")}'`).join(" ");
  return `mkdir -p ${QUARANTINE_DIR} && ${soundServerCommand()} && ${screenCommand()} && exec chromium-browser ${flags} 3<&0 4>&1 1>&2`;
}

export interface OpenedBrowser { browser: Browser; /** A loopback WebSocket onto the same Chromium for Playwright (one connection, unguessable path). */ cdpUrl: string; close(): Promise<void> }

/** Starts Chromium in the machine (as the unprivileged user) and connects puppeteer to it. */
export async function openBrowser(machine: string, proxy: string): Promise<OpenedBrowser> {
  const child = Bun.spawn([CONTAINER_BIN(), "exec", "-i", "--user", "agent", machine, "sh", "-c", chromiumCommand(proxy)], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  return connectPipe(child, "browser");
}

/** The pipe of a started Chromium, shared by puppeteer (this process's viewer, profiles, downloads) and Playwright (the agent's actions). */
export async function connectPipe(child: { stdin: { write(data: string): unknown; flush(): unknown }; stdout: AsyncIterable<Uint8Array>; kill(): void }, _label: string): Promise<OpenedBrowser> {
  const mux = new CdpMux((message) => { child.stdin.write(`${message}\0`); void child.stdin.flush(); });
  const transport: ConnectionTransport = {
    send(message: string) { own.send(message); },
    close() { child.kill(); },
    onmessage: undefined,
    onclose: undefined,
  };
  const own = mux.attach((message) => { transport.onmessage?.(message); });
  void (async () => {
    const frames = new NulFrames();
    try { for await (const chunk of child.stdout) for (const message of frames.push(chunk)) mux.fromBrowser(message); } catch { /* the machine went away */ }
    transport.onclose?.();
  })();
  const endpoint = serveMux(mux);
  const browser = await puppeteer.connect({ transport, protocol: "cdp" });
  return { browser, cdpUrl: endpoint.url, close: async () => { endpoint.close(); await browser.close().catch(() => undefined); child.kill(); } };
}

/** A page whose proxy sign-in is the session's strict relay token (Chromium has no way to carry it in the flag). */
export async function openPage(browser: Browser, relayPassword: string): Promise<Page> {
  return preparePage(browser, await browser.newPage(), relayPassword);
}

/** The setup every tab gets, the first and each popup after it. */
export async function preparePage(browser: Browser, page: Page, relayPassword: string): Promise<Page> {
  await page.authenticate({ username: "", password: relayPassword });
  // The headless build names itself in its user agent; a person's browser does not. Same version, same platform, one word less.
  await page.setUserAgent((await browser.userAgent()).replace("HeadlessChrome", "Chrome")).catch(() => undefined);
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" }).catch(() => undefined);
  return page;
}
