// STACK-WATCH-01: reading a podcast feed. RSS 2.0 with the iTunes tags is the only shape handled; the parser is deliberately small (no XML
// dependency): it takes the channel title and, per <item>, the guid, title, publish date and the enclosure address. Anything it cannot
// read is left out of the result, never guessed.

export interface FeedItem { guid: string; title: string; enclosureUrl: string; publishedAt: string | null; order: number }
export interface ParsedFeed { title: string | null; items: FeedItem[] }

export const FEED_MAX_ITEMS = 300;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") { const code = body[1]!.toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10); return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole; }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}
/** The text of a tag's content: CDATA taken as written, anything else with tags removed and entities decoded. */
function textOf(raw: string): string {
  const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let out = "", last = 0;
  for (let match = cdata.exec(raw); match; match = cdata.exec(raw)) { out += decodeEntities(raw.slice(last, match.index).replace(/<[^>]*>/g, "")) + match[1]; last = match.index + match[0].length; }
  out += decodeEntities(raw.slice(last).replace(/<[^>]*>/g, ""));
  return out.replace(/\s+/g, " ").trim();
}
function firstTag(block: string, name: string): string | null {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
  const match = re.exec(block);
  return match ? textOf(match[1]!) : null;
}
function attr(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  const value = match ? (match[1] ?? match[2] ?? "") : null;
  return value === null ? null : decodeEntities(value).trim();
}
function isoDate(text: string | null): string | null {
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The normalised feed address the watch is keyed by: http or https only, lowercase scheme and host, default port and fragment dropped. Throws a plain sentence for anything else. */
export function normaliseFeedUrl(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new Error("That feed address is not a web address. Use a full link that starts with https://."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http and https feed addresses can be watched. Use a link that starts with https://.");
  if (url.username || url.password) throw new Error("A feed address with a user name or password in it cannot be watched. Use the plain feed link.");
  url.hash = "";
  return url.toString();
}

export function parseFeed(xml: string): ParsedFeed {
  if (!/<(rss|channel)[\s>]/i.test(xml)) throw new Error("That address did not return an RSS podcast feed. Check the feed address.");
  const firstItem = xml.search(/<item[\s>]/i);
  const head = firstItem < 0 ? xml : xml.slice(0, firstItem);
  const title = firstTag(head, "title");
  const items: FeedItem[] = [];
  const blocks = xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi);
  let order = 0;
  for (const block of blocks) {
    const body = block[1]!;
    const enclosure = /<enclosure\b[^>]*>/i.exec(body);
    const enclosureUrl = enclosure ? attr(enclosure[0], "url") : null;
    if (!enclosureUrl || !/^https?:\/\//i.test(enclosureUrl)) { order++; continue; }
    const guid = firstTag(body, "guid") || enclosureUrl;
    items.push({ guid: guid.slice(0, 500), title: (firstTag(body, "title") || "Untitled episode").slice(0, 300), enclosureUrl, publishedAt: isoDate(firstTag(body, "pubDate")), order: order++ });
    if (items.length >= FEED_MAX_ITEMS) break;
  }
  const seen = new Set<string>();
  return { title: title ? title.slice(0, 300) : null, items: items.filter((item) => (seen.has(item.guid) ? false : (seen.add(item.guid), true))) };
}

/** Newest first: by publish date when the item has one, else the feed's own order (which is newest first by convention). */
export function newestFirst(items: FeedItem[]): FeedItem[] {
  const dated = items.every((item) => item.publishedAt !== null);
  return [...items].sort((a, b) => (dated && a.publishedAt !== b.publishedAt ? b.publishedAt!.localeCompare(a.publishedAt!) : a.order - b.order));
}
