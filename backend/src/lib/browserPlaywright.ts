// BROWSER-25: the agent's actions run on Playwright (playwright-core, Apache-2.0), attached over the loopback relay to the same Chromium
// the viewer shows. Playwright brings what we no longer build by hand: auto-wait before every action, pointer-hit checks, iframes and open
// shadow roots in the snapshot, select by label, dialogs, key combinations. No browser is downloaded and nothing leaves the machine:
// the library only talks to the relay endpoint. The viewer, the person's input, downloads, profiles and the screen capture stay on puppeteer.
import { chromium, type Dialog, type Page } from "playwright-core";
import type { ElementInfo } from "./browserSessions";

/** How long one action waits for its element to appear, be visible, enabled and steady before it gives up. */
export const ACTION_TIMEOUT_MS = 8_000;

export interface PwDriver {
  /** Points the driver at the tab with this Chromium target id (the one the viewer shows). */
  focus(targetId: string): Promise<void>;
  /** The page as Playwright's AI snapshot: a text tree whose interactive nodes carry refs like e12 (f1e3 inside a frame). */
  snapshot(): Promise<string>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string, submit: boolean): Promise<void>;
  select(ref: string, value: string): Promise<void>;
  press(key: string): Promise<void>;
  scroll(dy: number): Promise<void>;
  /** What the element behind a ref really is (tag, type, form), for the secret-field and mutating guards. Null when it cannot be read. */
  describe(ref: string): Promise<ElementInfo | null>;
  close(): Promise<void>;
}

/** A page's own prompts must never freeze the browser: an alert is accepted, a confirm or prompt is dismissed (answered "no"). */
export const answerDialog = (dialog: Dialog): Promise<void> => (dialog.type() === "alert" || dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(() => undefined);

export async function attachPlaywright(cdpUrl: string): Promise<PwDriver> {
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 15_000 });
  const context = browser.contexts()[0];
  if (context === undefined) throw new Error("the browser has no window to drive");
  context.setDefaultTimeout(ACTION_TIMEOUT_MS);
  // The tab in front is the newest one still open, the same rule the viewer follows.
  const tabs: Page[] = [];
  const watch = (page: Page): void => {
    tabs.push(page);
    page.on("dialog", (dialog) => { void answerDialog(dialog); });
    page.on("close", () => { const at = tabs.indexOf(page); if (at >= 0) tabs.splice(at, 1); });
  };
  for (const page of context.pages()) watch(page);
  context.on("page", watch);
  let fronted: Page | null = null;
  const ids = new WeakMap<Page, string>();
  const idOf = async (page: Page): Promise<string | null> => {
    const known = ids.get(page); if (known !== undefined) return known;
    const client = await context.newCDPSession(page);
    try { const { targetInfo } = await client.send("Target.getTargetInfo"); ids.set(page, targetInfo.targetId); return targetInfo.targetId; } catch { return null; } finally { await client.detach().catch(() => undefined); }
  };
  const current = (): Page => {
    const page = fronted !== null && tabs.includes(fronted) ? fronted : tabs.at(-1);
    if (page === undefined) throw new Error("the browser has no open page");
    return page;
  };
  const target = (ref: string) => current().locator(`aria-ref=${ref}`);
  return {
    async focus(targetId) { for (const page of tabs) if (await idOf(page) === targetId) { fronted = page; return; } },
    snapshot: () => current().ariaSnapshot({ mode: "ai" }),
    click: (ref) => target(ref).click(),
    async type(ref, text, submit) {
      const locator = target(ref);
      // fill sets the whole value the way a person pasting would; an element that is not a field takes typed keys after a click.
      try { await locator.fill(text); } catch (error) {
        if (!/not an <input>|not editable|cannot be filled|Element is not/i.test(error instanceof Error ? error.message : "")) throw error;
        await locator.click(); await current().keyboard.type(text);
      }
      if (submit) await current().keyboard.press("Enter");
    },
    select: async (ref, value) => { await target(ref).selectOption(value); },
    press: (key) => current().keyboard.press(key),
    async describe(ref) {
      // A fixed script: reads only the element's own attributes, lowercase, and never any of its text.
      // The backend has no DOM lib, so the page-side element shape is declared inline.
      type PageEl = { tagName: string; getAttribute(name: string): string | null; hasAttribute(name: string): boolean; closest(selector: string): PageEl | null };
      try {
        return await target(ref).evaluate((node) => {
          const el = node as unknown as PageEl;
          const form = el.closest("form");
          return {
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute("type")?.toLowerCase() ?? null,
            autocomplete: el.getAttribute("autocomplete")?.toLowerCase() ?? null,
            inputmode: el.getAttribute("inputmode")?.toLowerCase() ?? null,
            href: el.tagName === "A" && el.hasAttribute("href"),
            form: form !== null ? { method: (form.getAttribute("method") ?? "get").toLowerCase() } : null,
          };
        });
      } catch { return null; }
    },
    async scroll(dy) {
      const page = current();
      const box = await page.evaluate("({ w: innerWidth, h: innerHeight })") as { w: number; h: number };
      await page.mouse.move(box.w / 2, box.h / 2);
      await page.mouse.wheel(0, dy);
    },
    close: () => browser.close().catch(() => undefined),
  };
}
