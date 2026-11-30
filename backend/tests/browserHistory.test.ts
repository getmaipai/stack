// The address bar's suggestions: addresses a browser session (or its saved sign-in) visited, then common sites. No query strings or fragments are kept.
import { afterEach, describe, expect, test } from "bun:test";
import { sqlite } from "@/db";
import { clearHistory, recordVisit, suggestAddresses } from "@/lib/browserHistory";

afterEach(() => { clearHistory("profile:home-signin"); clearHistory("session:s1"); clearHistory("session:s2"); });

describe("browser history suggestions", () => {
  test("visited pages come first, most visited first, then common sites; text matches the address or the title", () => {
    recordVisit("session:s1", "https://news.example.com/world?utm=x#top", "World news");
    recordVisit("session:s1", "https://news.example.com/world", "World news");
    recordVisit("session:s1", "https://shop.example.com/", "Shop");
    const rows = suggestAddresses("session:s1", "exam");
    expect(rows.map((r) => r.address).slice(0, 2)).toEqual(["https://news.example.com/world", "https://shop.example.com/"]);
    expect(rows[0]).toMatchObject({ kind: "visited", title: "World news" });
    expect(suggestAddresses("session:s1", "shop").some((r) => r.address === "https://shop.example.com/")).toBe(true);
    expect(suggestAddresses("session:s1", "wiki").every((r) => r.kind === "site")).toBe(true);
    expect(suggestAddresses("session:s1", "wiki")[0]!.address).toBe("https://www.wikipedia.org/");
  });
  test("nothing is kept for a blank page, a non-web address, or a query string", () => {
    recordVisit("session:s1", "about:blank", ""); recordVisit("session:s1", "chrome://settings", ""); recordVisit("session:s1", "https://a.example.com/path?token=secret", "A");
    const all = suggestAddresses("session:s1", "a.example.com").map((r) => r.address).join(" ");
    expect(all).toContain("https://a.example.com/path");
    expect(all).not.toContain("secret");
    expect(suggestAddresses("session:s1", "chrome")).toEqual([]);
  });
  test("a session without a saved sign-in forgets in memory only; a saved sign-in keeps its list in the database and sessions never see each other's", () => {
    recordVisit("profile:home-signin", "https://bank.example.com/", "Bank");
    recordVisit("session:s2", "https://other.example.com/", "Other");
    expect(suggestAddresses("session:s1", "bank")).toEqual([]);
    expect(suggestAddresses("profile:home-signin", "bank")[0]).toMatchObject({ address: "https://bank.example.com/", kind: "visited" });
    expect((sqlite.query("SELECT COUNT(*) AS n FROM browser_history").get() as { n: number }).n).toBe(1);
    clearHistory("profile:home-signin");
    expect(suggestAddresses("profile:home-signin", "bank")).toEqual([]);
  });
  test("the list stays small: the least recently seen address goes first", () => {
    for (let i = 0; i < 520; i++) recordVisit("session:s1", `https://site${i}.example.com/`, "", i + 1);
    expect(suggestAddresses("session:s1", "site0.example")).toEqual([]);
    expect(suggestAddresses("session:s1", "site519.example")).toHaveLength(1);
  });
});

describe("the suggest route", () => {
  test("answers from the session's own list, and an unknown session gets the Stack's sentence", async () => {
    const { app } = await import("@/app");
    const { browserSessions } = await import("@/lib/browserHub");
    const page = { calls: [], goto: async (u: string) => ({ status: 200, url: u }), url: () => "about:blank", title: async () => "", axTree: async () => ({ role: "RootWebArea", name: "", children: [] }), screenshot: async () => new Uint8Array() } as never;
    browserSessions.add("hist-route", page);
    try {
      recordVisit("session:hist-route", "https://docs.example.com/guide", "Guide");
      const ok = await app.request("/stack/v1/browser/sessions/hist-route/suggest?q=docs");
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { suggestions: Array<{ address: string }> }).suggestions[0]!.address).toBe("https://docs.example.com/guide");
      const gone = await app.request("/stack/v1/browser/sessions/nope/suggest?q=docs");
      expect(gone.status).toBe(404);
    } finally { clearHistory("session:hist-route"); }
  });
});
