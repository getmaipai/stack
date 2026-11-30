// Address suggestions for the hosted browser's address bar. The Stack owns the visited list (Home only shows the screen).
// What is kept: the web address without its query string or fragment (those can hold tokens), a page title and a count.
// A session with a saved sign-in keeps its list in stack.db under that profile's name and it goes when the profile is deleted;
// any other session keeps its list in memory only and it is gone when the Stack restarts. Nothing here is sent anywhere.
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { browserHistory } from "@/db/schema";

export interface AddressSuggestion { address: string; title?: string; kind: "visited" | "site" }
const MAX_PER_OWNER = 500;
const MAX_MEMORY_OWNERS = 50;
const memory = new Map<string, Map<string, { title: string; visits: number; lastAt: number }>>();

/** Well known sites offered after the visited pages. A fixed list, not a search. */
export const COMMON_SITES: ReadonlyArray<{ host: string; name: string }> = [
  { host: "www.wikipedia.org", name: "Wikipedia" }, { host: "www.youtube.com", name: "YouTube" }, { host: "github.com", name: "GitHub" },
  { host: "www.google.com", name: "Google" }, { host: "duckduckgo.com", name: "DuckDuckGo" }, { host: "www.bing.com", name: "Bing" },
  { host: "news.ycombinator.com", name: "Hacker News" }, { host: "www.reddit.com", name: "Reddit" }, { host: "www.bbc.com", name: "BBC" },
  { host: "www.nytimes.com", name: "The New York Times" }, { host: "www.theguardian.com", name: "The Guardian" }, { host: "www.weather.gov", name: "National Weather Service" },
  { host: "www.amazon.com", name: "Amazon" }, { host: "www.ebay.com", name: "eBay" }, { host: "www.netflix.com", name: "Netflix" },
  { host: "www.twitch.tv", name: "Twitch" }, { host: "www.imdb.com", name: "IMDb" }, { host: "stackoverflow.com", name: "Stack Overflow" },
  { host: "developer.mozilla.org", name: "MDN Web Docs" }, { host: "www.linkedin.com", name: "LinkedIn" }, { host: "www.facebook.com", name: "Facebook" },
  { host: "www.instagram.com", name: "Instagram" }, { host: "x.com", name: "X" }, { host: "mail.google.com", name: "Gmail" },
  { host: "maps.google.com", name: "Google Maps" }, { host: "www.openstreetmap.org", name: "OpenStreetMap" }, { host: "archive.org", name: "Internet Archive" },
  { host: "www.npr.org", name: "NPR" }, { host: "www.apple.com", name: "Apple" }, { host: "www.microsoft.com", name: "Microsoft" },
];

/** The web address to remember: http or https only, no query, no fragment. Null for anything else (a blank page, a browser page). */
export function keepable(address: string): string | null {
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return `${url.origin}${url.pathname}`;
}

export function recordVisit(owner: string, address: string, title: string, now: number = Date.now()): void {
  const kept = keepable(address);
  if (kept === null) return;
  const name = title.slice(0, 120);
  if (owner.startsWith("profile:")) {
    const profile = owner.slice(8);
    const row = db.select().from(browserHistory).where(and(eq(browserHistory.profile, profile), eq(browserHistory.address, kept))).get();
    if (row) db.update(browserHistory).set({ visits: row.visits + 1, lastAt: now, title: name || row.title }).where(and(eq(browserHistory.profile, profile), eq(browserHistory.address, kept))).run();
    else db.insert(browserHistory).values({ profile, address: kept, title: name, visits: 1, lastAt: now }).run();
    const count = db.select({ n: sql<number>`count(*)` }).from(browserHistory).where(eq(browserHistory.profile, profile)).get()?.n ?? 0;
    if (count > MAX_PER_OWNER) db.run(sql`DELETE FROM browser_history WHERE profile = ${profile} AND address IN (SELECT address FROM browser_history WHERE profile = ${profile} ORDER BY last_at ASC LIMIT ${count - MAX_PER_OWNER})`);
    return;
  }
  let list = memory.get(owner);
  if (!list) { list = new Map(); memory.set(owner, list); if (memory.size > MAX_MEMORY_OWNERS) memory.delete(memory.keys().next().value as string); }
  const row = list.get(kept);
  list.set(kept, { title: name || row?.title || "", visits: (row?.visits ?? 0) + 1, lastAt: now });
  if (list.size > MAX_PER_OWNER) { let oldest = ""; let at = Infinity; for (const [key, v] of list) if (v.lastAt < at) { at = v.lastAt; oldest = key; } list.delete(oldest); }
}

export function clearHistory(owner: string): void {
  if (owner.startsWith("profile:")) db.delete(browserHistory).where(eq(browserHistory.profile, owner.slice(8))).run();
  else memory.delete(owner);
}

const bare = (address: string): string => address.replace(/^https?:\/\//, "").replace(/^www\./, "");

export function suggestAddresses(owner: string | null, text: string, limit = 8): AddressSuggestion[] {
  const q = text.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");
  if (q === "") return [];
  const rows: Array<{ address: string; title: string; visits: number; lastAt: number }> = owner === null ? [] : owner.startsWith("profile:")
    ? db.select().from(browserHistory).where(eq(browserHistory.profile, owner.slice(8))).all().map((r) => ({ address: r.address, title: r.title, visits: r.visits, lastAt: r.lastAt }))
    : [...(memory.get(owner) ?? new Map()).entries()].map(([address, v]) => ({ address, ...v }));
  const visited = rows
    .map((r) => { const b = bare(r.address).toLowerCase(); return { r, rank: b.startsWith(q) ? 0 : b.includes(q) || r.title.toLowerCase().includes(q) ? 1 : 2 }; })
    .filter((x) => x.rank < 2)
    .sort((a, b) => a.rank - b.rank || b.r.visits - a.r.visits || b.r.lastAt - a.r.lastAt)
    .map<AddressSuggestion>(({ r }) => ({ address: r.address, ...(r.title ? { title: r.title } : {}), kind: "visited" }));
  const seen = new Set(visited.map((v) => v.address));
  const sites: AddressSuggestion[] = [];
  for (const s of COMMON_SITES) {
    const address = `https://${s.host}/`;
    if (seen.has(address)) continue;
    if (bare(address).startsWith(q) || s.name.toLowerCase().startsWith(q) || s.host.includes(q)) sites.push({ address, title: s.name, kind: "site" });
  }
  return [...visited, ...sites].slice(0, limit);
}
