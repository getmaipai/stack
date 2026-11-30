// The clipboard bridge against a real Chromium page (opt-in: STACK_REAL_CHROME=/path/to/chrome). Uses a local page, since the hosted browser
// refuses home-network addresses: this checks the page-side behaviour (one insertion into the focused field, the selection read back, cut,
// and a password field that is never read) with the same adapter the hosted browser uses.
import { describe, expect, test } from "bun:test";
import puppeteer from "puppeteer-core";
import { pageAdapter } from "@/lib/browserHub";

const chrome = process.env.STACK_REAL_CHROME;
const html = `<!doctype html><input id="a"><textarea id="b">copy these words</textarea><input id="p" type="password" value="hunter2hunter2"><p id="t">A plain paragraph to select.</p><div id="e" contenteditable>edit me</div>`;

describe.skipIf(!chrome)("clipboard bridge, real Chromium", () => {
  test("paste inserts once into the focused field; copy reads the selection; cut removes it; a password is never read", async () => {
    const browser = await puppeteer.launch({ executablePath: chrome!, headless: true, args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      const adapter = pageAdapter(page);
      await page.focus("#a");
      await adapter.insertText!("first line\nsecond ünï 🙂");
      expect(await page.$eval("#a", (el) => (el as HTMLInputElement).value)).toBe("first line second ünï 🙂"); // a one-line input turns the newline into a space
      await page.focus("#b");
      await adapter.insertText!("A\nB");
      expect(await page.$eval("#b", (el) => (el as HTMLTextAreaElement).value)).toContain("A\nB");
      await page.$eval("#b", (el) => { (el as HTMLTextAreaElement).setSelectionRange(0, 0); });
      await page.$eval("#b", (el) => { const t = el as HTMLTextAreaElement; t.focus(); t.setSelectionRange(t.value.indexOf("copy"), t.value.indexOf("copy") + 4); });
      expect(await adapter.selectedText!(false)).toEqual({ text: "copy", editable: true });
      expect(await adapter.selectedText!(true)).toEqual({ text: "copy", editable: true });
      expect(await page.$eval("#b", (el) => (el as HTMLTextAreaElement).value)).not.toContain("copy these");
      await page.$eval("#t", (el) => { (el.ownerDocument.activeElement as HTMLElement | null)?.blur(); const r = document.createRange(); r.selectNodeContents(el); const s = getSelection()!; s.removeAllRanges(); s.addRange(r); });
      expect(await adapter.selectedText!(true)).toEqual({ text: "A plain paragraph to select.", editable: false });
      expect(await page.$eval("#t", (el) => el.textContent)).toBe("A plain paragraph to select."); // a selection that is not editable is never cut
      await page.$eval("#p", (el) => { const p = el as HTMLInputElement; p.focus(); p.select(); });
      expect(await adapter.selectedText!(false)).toEqual({ text: "", editable: false });
    } finally { await browser.close(); }
  }, 60_000);
});
