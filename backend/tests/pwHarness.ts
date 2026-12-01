// Test helper: a local headless Chromium on the debugging pipe, the same wiring as the machine's (fd 3 in, fd 4 out), shared by puppeteer and Playwright.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { chromium } from "playwright-core";
import { connectPipe, type OpenedBrowser } from "@/lib/browserDriver";

export function localChromium(): string | null {
  const root = `${homedir()}/Library/Caches/ms-playwright`;
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell"))) {
    const exe = `${root}/${dir}/chrome-headless-shell-mac-arm64/chrome-headless-shell`;
    if (existsSync(exe)) return exe;
  }
  return null;
}

export async function openLocal(exe: string): Promise<OpenedBrowser> {
  const child = Bun.spawn(["sh", "-c", `exec '${exe}' --remote-debugging-pipe --no-sandbox --disable-gpu about:blank 3<&0 4>&1 1>&2`], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  return connectPipe(child, "test");
}

export async function playwrightOn(opened: OpenedBrowser) {
  return chromium.connectOverCDP(opened.cdpUrl);
}
