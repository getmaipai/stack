// BROWSER-03a: drives Chromium inside a browser machine. Chromium is started with its debugging pipe (no port),
// carried over `container exec`: fd 3 is the exec's stdin and fd 4 its stdout, messages are JSON ending in a NUL byte.
// puppeteer-core speaks the protocol over a custom transport (verified under Bun 2026-11-28).
import puppeteer, { type Browser, type ConnectionTransport, type Page } from "puppeteer-core";
import { chromiumArgs } from "@/lib/browserMachine";
import { QUARANTINE_DIR } from "@/lib/browserDownloads";
import { soundServerCommand } from "@/lib/browserAudio";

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

/** The shell line run inside the machine: Chromium with fd 3 from stdin and fd 4 to stdout, its own logging moved to stderr. */
export function chromiumCommand(proxy: string): string {
  const flags = chromiumArgs({ proxy }).map((flag) => `'${flag.replaceAll("'", "'\\''")}'`).join(" ");
  return `mkdir -p ${QUARANTINE_DIR} && ${soundServerCommand()} && exec chromium-browser ${flags} 3<&0 4>&1 1>&2`;
}

export interface OpenedBrowser { browser: Browser; close(): Promise<void> }

/** Starts Chromium in the machine (as the unprivileged user) and connects puppeteer to it. */
export async function openBrowser(machine: string, proxy: string): Promise<OpenedBrowser> {
  const child = Bun.spawn([CONTAINER_BIN(), "exec", "-i", "--user", "agent", machine, "sh", "-c", chromiumCommand(proxy)], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const transport: ConnectionTransport = {
    send(message: string) { child.stdin.write(`${message}\0`); void child.stdin.flush(); },
    close() { child.kill(); },
    onmessage: undefined,
    onclose: undefined,
  };
  void (async () => {
    const frames = new NulFrames();
    try { for await (const chunk of child.stdout) for (const message of frames.push(chunk)) transport.onmessage?.(message); } catch { /* the machine went away */ }
    transport.onclose?.();
  })();
  const browser = await puppeteer.connect({ transport, protocol: "cdp" });
  return { browser, close: async () => { await browser.close().catch(() => undefined); child.kill(); } };
}

/** A page whose proxy sign-in is the session's strict relay token (Chromium has no way to carry it in the flag). */
export async function openPage(browser: Browser, relayPassword: string): Promise<Page> {
  const page = await browser.newPage();
  await page.authenticate({ username: "", password: relayPassword });
  // The headless build names itself in its user agent; a person's browser does not. Same version, same platform, one word less.
  await page.setUserAgent((await browser.userAgent()).replace("HeadlessChrome", "Chrome")).catch(() => undefined);
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" }).catch(() => undefined);
  return page;
}
