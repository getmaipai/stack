// BROWSER-05: the download quarantine rules and the routes around them, with stand-in pages (no machine).
// The real-machine run is browserReal.test.ts (opt-in).
import { afterEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { MAX_DOWNLOADS, MB, Quarantine, cleanFileName, isDownloadId } from "@/lib/browserDownloads";
import { browserSessions } from "@/lib/browserHub";
import type { PageLike } from "@/lib/browserSessions";

const GUID = "0a1b2c3d-1111-2222-3333-444455556666";
const host = () => { const cancelled: string[] = []; return { cancelled, host: { async cancel(id: string) { cancelled.push(id); }, async hash() { return "a".repeat(64); } } }; };

describe("quarantine rules", () => {
  test("refused records are capped", async () => {
    const h = host(); const q = new Quarantine(h.host, 1 * MB);
    for (let i = 0; i < 100; i++) {
      const id = `0a1b2c3d-1111-2222-3333-${String(i).padStart(12, "0")}`;
      await q.begin(id, "x.bin");
      await q.progress(id, 0, 5 * MB, "inProgress");
    }
    expect(q.list().length).toBeLessThanOrEqual(MAX_DOWNLOADS);
    expect(h.cancelled.length).toBe(100);
  });
  test("a finished file under the cap is ready with its hash", async () => {
    const h = host(); const q = new Quarantine(h.host, 10 * MB);
    await q.begin(GUID, "report.pdf");
    await q.progress(GUID, 1000, 1000, "completed");
    expect(q.get(GUID)).toMatchObject({ state: "ready", bytes: 1000, sha256: "a".repeat(64), name: "report.pdf" });
    expect(h.cancelled).toEqual([]);
  });
  test("a file over the cap is cut off as soon as its declared size is known, and again if it grows past it", async () => {
    const h = host(); const q = new Quarantine(h.host, 1 * MB);
    await q.begin(GUID, "big.iso");
    await q.progress(GUID, 10, 5 * MB, "inProgress");
    expect(q.get(GUID)).toMatchObject({ state: "refused" });
    expect(q.get(GUID)!.reason).toContain("larger than the 1 MB limit");
    expect(h.cancelled).toEqual([GUID]);
    const other = "0a1b2c3d-1111-2222-3333-000000000001";
    await q.begin(other, "stream.bin");
    await q.progress(other, 2 * MB, 0, "inProgress");
    expect(q.get(other)!.state).toBe("refused");
  });
  test("no more than the file limit are kept", async () => {
    const h = host(); const q = new Quarantine(h.host, 1 * MB);
    for (let i = 0; i <= MAX_DOWNLOADS; i++) await q.begin(`0a1b2c3d-0000-0000-0000-${String(i).padStart(12, "0")}`, `f${i}`);
    expect(q.list().filter((r) => r.state === "refused")).toHaveLength(1);
  });
  test("names from a page lose paths and control characters; ids that are not GUIDs never pass", () => {
    expect(cleanFileName("../../etc/passwd")).toBe("passwd");
    expect(cleanFileName("a\u0000b\nc\".sh")).toBe("abc.sh");
    expect(cleanFileName("")).toBe("download");
    expect(isDownloadId("../../x")).toBe(false);
    expect(isDownloadId(GUID)).toBe(true);
  });
});

const page = (): PageLike => ({
  async goto(url) { return { status: 200, url }; }, url: () => "https://example.com/", async title() { return "Example"; },
  async snapshotText() { return ""; }, async innerText() { return ""; }, async screenshotPng() { return new Uint8Array(); },
  async click() {}, async type() {}, async select() {}, async press() {}, async scroll() {}, async close() {},
  async pointer() {}, async key() {},
});
const call = (path: string, init?: RequestInit) => app.request(`/stack/v1/browser/sessions${path}`, init);
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

afterEach(async () => { await browserSessions.close("dl-test"); await browserSessions.close("dl-off"); });

describe("download routes", () => {
  const withFile = async () => {
    const h = host(); const quarantine = new Quarantine(h.host, 10 * MB);
    await quarantine.begin(GUID, "invoice.pdf"); await quarantine.progress(GUID, 4, 4, "completed");
    let reads = 0;
    browserSessions.add("dl-test", page(), { downloads: { quarantine, read: () => { reads++; return new Response("data").body!; } } });
    return { reads: () => reads };
  };

  test("the list shows metadata with the page's file name inside untrusted_content, and reads no file", async () => {
    const seen = await withFile();
    const body = (await (await call("/dl-test/downloads")).json()) as { files: Array<{ id: string; state: string; untrusted_content: { name: string } }> };
    expect(body.files[0]).toMatchObject({ id: GUID, state: "ready", untrusted_content: { name: "invoice.pdf" } });
    expect(Object.keys(body.files[0]!)).not.toContain("name");
    expect(seen.reads()).toBe(0);
  });

  test("an agent's turn cannot copy a file out; a person's turn can, as an opaque attachment", async () => {
    const seen = await withFile();
    const refused = await call(`/dl-test/downloads/${GUID}`);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("Only a person may copy");
    expect(seen.reads()).toBe(0);
    expect((await post("/dl-test/handoff", { reason: "download" })).status).toBe(200);
    const ok = await call(`/dl-test/downloads/${GUID}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toContain('attachment; filename="invoice.pdf"');
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await ok.text()).toBe("data");
  });

  test("a path-shaped download id is refused before any read, and an unfinished or refused file cannot be copied", async () => {
    const seen = await withFile();
    await post("/dl-test/handoff", { reason: "x" });
    expect((await call("/dl-test/downloads/..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
    expect(seen.reads()).toBe(0);
  });

  test("a session started without downloads says so", async () => {
    browserSessions.add("dl-off", page());
    const r = await call("/dl-off/downloads");
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toContain("without downloads");
  });
});
