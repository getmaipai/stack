// YT-FEED-01: one channel's or playlist's public upload feed. One request, through the egress door, so the service wall
// counts, spaces and stops it like every other read. Nothing here retries, follows a redirect or looks a name up.
import { XMLParser } from "fast-xml-parser";
import { egressFetch } from "@/egress/door";
import { chooseYouTubeExit } from "@/egress/serviceWall/exits";
import { classifyStatus, YouTubeReadError } from "./errors";

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^(?:PL|UU|LL|FL|OLAK5uy_)[A-Za-z0-9_-]{10,64}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export interface FeedItem { id: string; title: string; published: string | null; short: boolean }
export interface Feed { channel_id: string; channel_title: string; items: FeedItem[] }

/** The feed address for a channel or playlist address or id, or null when it cannot be told without a second request. */
export function feedUrl(value: string): string | null {
  const build = (name: "channel_id" | "playlist_id" | "user", id: string): string => `https://www.youtube.com/feeds/videos.xml?${name}=${encodeURIComponent(id)}`;
  if (CHANNEL_ID.test(value)) return build("channel_id", value);
  if (PLAYLIST_ID.test(value)) return build("playlist_id", value);
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || !["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname) || url.port || url.username || url.password) return null;
  const [first = "", second = ""] = url.pathname.split("/").filter(Boolean);
  if (first === "channel" && CHANNEL_ID.test(second)) return build("channel_id", second);
  if (first === "user" && /^[A-Za-z0-9._-]{1,100}$/.test(second)) return build("user", second);
  const list = url.searchParams.get("list") ?? "";
  if (first === "playlist" && PLAYLIST_ID.test(list)) return build("playlist_id", list);
  return null;
}

// htmlEntities also decodes numeric references, in the same single pass.
const parser = new XMLParser({
  parseTagValue: false, htmlEntities: true, removeNSPrefix: false, ignoreDeclaration: true,
  ignoreAttributes: false, attributeNamePrefix: "@",
  isArray: (name) => name === "entry",
});

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function parseFeed(xml: string): Feed {
  const unreadable = () => new YouTubeReadError("transient", "YouTube sent an upload list the Stack could not read. Try again later.");
  // A feed never declares a document type; refusing one keeps custom entities out.
  if (/<!DOCTYPE/i.test(xml)) throw unreadable();
  let feed: any;
  try { feed = parser.parse(xml, true)?.feed; } catch { throw unreadable(); }
  if (!feed || typeof feed !== "object") throw unreadable();
  const items: FeedItem[] = [];
  for (const entry of (feed.entry ?? []) as any[]) {
    const id = text(entry?.["yt:videoId"]);
    if (!VIDEO_ID.test(id)) continue;
    const published = text(entry.published);
    // The feed links a Short under /shorts/; every other upload under /watch.
    const links = ([] as any[]).concat(entry.link ?? []);
    items.push({ id, title: text(entry.title), published: Number.isFinite(Date.parse(published)) ? published : null, short: links.some((link) => text(link?.["@href"]).includes("/shorts/")) });
  }
  // The feed's own channel id is sometimes sent without its "UC".
  const raw = text(feed["yt:channelId"]) || text(feed.entry?.[0]?.["yt:channelId"]);
  const channelId = CHANNEL_ID.test(raw) ? raw : CHANNEL_ID.test(`UC${raw}`) ? `UC${raw}` : "";
  return { channel_id: channelId, channel_title: text(feed.title), items };
}

async function readCapped(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Breaking out of the loop cancels the body, which also gives the limiter's background slot back.
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new YouTubeReadError("transient", "YouTube sent an upload list that is too large to read. Try again later.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readFeed(url: string, options: { egress?: string; background: boolean; signal?: AbortSignal; send?: typeof egressFetch }): Promise<Feed> {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const purpose = options.background ? "youtube.check" : "youtube";
  const chosen = chooseYouTubeExit({ ...(options.egress === undefined ? {} : { call: options.egress }), purpose, host: new URL(url).hostname, background: options.background }).route;
  const egress = chosen === "direct" ? "direct" : chosen.name;
  const response = await (options.send ?? egressFetch)("youtube", url, {
    egress,
    background: options.background,
    maxRedirects: 0,
    signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const kind = classifyStatus(response.status) ?? "transient";
    throw new YouTubeReadError(kind, kind === "gone"
      ? "YouTube has no upload list at that address. Check the link and follow it again."
      : "YouTube did not send the upload list. Try again later.");
  }
  return parseFeed(await readCapped(response));
}
