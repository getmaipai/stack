import { egressFetch } from "@/egress/door";
import { loadForResolve } from "@/egress/store";
import { resolveEgress } from "@/egress/resolve";
import { DIRECT } from "@/egress/types";
import { YouTubeReadError } from "./errors";

const API = "https://www.youtube.com/youtubei/v1";
const USER_AGENT = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version (unlike Gecko)";
const CLIENT = { clientName: "TVHTML5", clientVersion: "7.20260101.00.00", hl: "en", gl: "US" };
export type AccountList = "subscriptions" | "watch_later" | "liked" | "playlists" | "playlist";
export type AccountItem = { kind: "channel" | "video" | "playlist"; id: string; title: string; channel_id?: string; channel_title?: string; duration_seconds?: number; set_video_id?: string };
type Sender = typeof egressFetch;
let injectedSend: Sender | null = null;
export function __setYouTubeAccountRequestSenderForTests(send: Sender | null): void { injectedSend = send; }

export class YouTubeAccountError extends Error {
  constructor(readonly code: string, readonly status = 503, message = "YouTube account request failed. Check the egress route and try again.") { super(message); }
}

function routeFor(egress?: string): string {
  const chosen = resolveEgress({ ...(egress === undefined ? {} : { call: egress }), purpose: "youtube", host: "www.youtube.com", ...loadForResolve() }).route;
  return chosen === DIRECT ? DIRECT : chosen.name;
}
function obj(value: unknown): Record<string, any> | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined; }
function text(value: any): string | undefined { return typeof value === "string" ? value : typeof value?.simpleText === "string" ? value.simpleText : Array.isArray(value?.runs) ? value.runs.map((run: any) => run?.text ?? "").join("") : undefined; }
function firstText(...values: any[]): string | undefined { for (const value of values) { const result = text(value); if (result) return result; } }
function authenticated(raw: unknown): boolean {
  let yes = false;
  const visit = (value: unknown) => { const node = obj(value); if (!node || yes) return; if (node.responseContext?.serviceTrackingParams && (node.contents || node.onResponseReceivedActions || node.onResponseReceivedEndpoints)) yes = true; if (Array.isArray(value)) value.forEach(visit); else Object.values(node).forEach(visit); };
  visit(raw); return yes;
}
function parseList(raw: unknown, list: AccountList): { items: AccountItem[]; continuation: string | null; complete: boolean } {
  if (!authenticated(raw)) throw new YouTubeAccountError("upstream_partial", 502, "YouTube returned an incomplete list page. Try again later.");
  const root = obj(raw)!;
  const items: AccountItem[] = []; const seen = new Set<string>(); let continuation: string | null = null; let recognized = false; let skippedItem = false;
  const add = (item?: AccountItem) => { if (!item) return; const key = `${item.kind}:${item.id}:${item.set_video_id ?? ""}`; if (!seen.has(key)) { seen.add(key); items.push(item); } };
  const visit = (value: unknown) => {
    const node = obj(value); if (!node) return;
    for (const entry of Array.isArray(node.continuations) ? node.continuations : []) {
      const continuationNode = obj(entry);
      const token = continuationNode?.nextContinuationData?.continuation ?? continuationNode?.reloadContinuationData?.continuation;
      if (typeof token === "string") { continuation = token; recognized = true; }
    }
    for (const [key, child] of Object.entries(node)) {
      const r = obj(child);
      if (key === "continuationItemRenderer" && r) { continuation = r.continuationEndpoint?.continuationCommand?.token ?? r.button?.buttonRenderer?.command?.continuationCommand?.token ?? continuation; recognized = true; }
      if (r && key === "tileRenderer") {
        const type = r.contentType;
        const id = r.contentId;
        if (typeof id === "string" && type === "TILE_CONTENT_TYPE_VIDEO") {
          recognized = true;
          const metadata = r.metadata?.tileMetadataRenderer;
          add({ kind: "video", id, title: firstText(metadata?.title) ?? "" });
        } else if (typeof id === "string" && type === "TILE_CONTENT_TYPE_CHANNEL") {
          recognized = true;
          add({ kind: "channel", id, title: firstText(r.metadata?.tileMetadataRenderer?.title) ?? "" });
        } else if (typeof id === "string" && type === "TILE_CONTENT_TYPE_PLAYLIST") {
          recognized = true;
          add({ kind: "playlist", id, title: firstText(r.metadata?.tileMetadataRenderer?.title) ?? "" });
        } else if (typeof id === "string") skippedItem = true;
      } else if (r && ["videoRenderer", "compactVideoRenderer", "gridVideoRenderer", "playlistVideoRenderer", "playlistVideoListRenderer"].includes(key)) {
        const id = r.videoId; if (typeof id === "string") { recognized = true; const channel = r.shortBylineText ?? r.longBylineText ?? r.ownerText; const duration = Number(r.lengthSeconds ?? r.lengthText?.simpleText?.replace(/\D/g, "")); add({ kind: "video", id, title: firstText(r.title, r.headline) ?? "", ...(typeof r.owner?.navigationEndpoint?.browseEndpoint?.browseId === "string" ? { channel_id: r.owner.navigationEndpoint.browseEndpoint.browseId } : {}), ...(text(channel) ? { channel_title: text(channel) } : {}), ...(Number.isFinite(duration) && duration > 0 ? { duration_seconds: duration } : {}), ...(typeof r.setVideoId === "string" ? { set_video_id: r.setVideoId } : {}) }); }
      } else if (r && ["channelRenderer", "gridChannelRenderer", "compactChannelRenderer"].includes(key)) {
        const id = r.channelId; if (typeof id === "string") { recognized = true; add({ kind: "channel", id, title: firstText(r.title) ?? "" }); }
      } else if (r && ["playlistRenderer", "gridPlaylistRenderer", "compactPlaylistRenderer"].includes(key)) {
        const id = r.playlistId; if (typeof id === "string") { recognized = true; add({ kind: "playlist", id, title: firstText(r.title) ?? "" }); }
      }
      if (r && key.endsWith("Renderer") && (typeof r.videoId === "string" || typeof r.channelId === "string" || typeof r.playlistId === "string" || typeof r.contentId === "string")) {
        const known = key === "tileRenderer" || ["videoRenderer", "compactVideoRenderer", "gridVideoRenderer", "playlistVideoRenderer", "playlistVideoListRenderer", "channelRenderer", "gridChannelRenderer", "compactChannelRenderer", "playlistRenderer", "gridPlaylistRenderer", "compactPlaylistRenderer"].includes(key);
        if (!known) skippedItem = true;
      }
      if (Array.isArray(child)) child.forEach(visit); else visit(child);
    }
  };
  visit(root);
  if (!recognized || (list === "playlist" && items.some((item) => item.kind !== "video"))) throw new YouTubeAccountError("upstream_partial", 502, "YouTube returned an unrecognized or partial list page. Try again later.");
  return { items, continuation, complete: continuation === null && !skippedItem };
}

function endpoint(list: AccountList, playlistId?: string): { path: string; body: Record<string, unknown> } {
  const browseId = list === "subscriptions" ? "FEsubscriptions" : list === "watch_later" ? "VLWL" : list === "liked" ? "VLLL" : list === "playlists" ? "FElibrary" : `VL${playlistId}`;
  return { path: "/browse", body: { browseId } };
}
export async function listAccount(input: { access_token: string; list: AccountList; playlist_id?: string; continuation?: string; background?: boolean; egress?: string }) {
  const route = routeFor(input.egress); const chosen = input.continuation ? { path: "/browse", body: { continuation: input.continuation } } : endpoint(input.list, input.playlist_id);
  const response = await (injectedSend ?? egressFetch)("youtube", `${API}${chosen.path}?prettyPrint=false`, { egress: route, method: "POST", headers: { Authorization: `Bearer ${input.access_token}`, "Content-Type": "application/json", "X-YouTube-Client-Name": "7", "X-YouTube-Client-Version": CLIENT.clientVersion, "User-Agent": USER_AGENT }, body: JSON.stringify({ context: { client: CLIENT }, ...chosen.body }), background: input.background ?? false, maxRedirects: 0 });
  if (response.status === 401) throw new YouTubeAccountError("expired", 401, "YouTube refused the linked account token. Refresh it or link the account again.");
  if (!response.ok) throw new YouTubeAccountError("upstream_failed", 502, "YouTube could not load this account list. Try again later.");
  let raw: unknown; try { raw = await response.json(); } catch { throw new YouTubeAccountError("upstream_partial", 502, "YouTube returned an unreadable list page. Try again later."); }
  return parseList(raw, input.list);
}

const mutations: Record<string, { path: string; body: (id: string) => Record<string, unknown> }> = {
  subscribe: { path: "/subscription/subscribe", body: (id) => ({ channelIds: [id], params: "EgIIAhgA" }) },
  unsubscribe: { path: "/subscription/unsubscribe", body: (id) => ({ channelIds: [id], params: "CgIIAhgA" }) },
  like: { path: "/like/like", body: (id) => ({ target: { videoId: id }, params: "CgIQAQ%3D%3D" }) },
  unlike: { path: "/like/removelike", body: (id) => ({ target: { videoId: id } }) },
  watch_later_add: { path: "/browse/edit_playlist", body: (id) => ({ playlistId: "WL", actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: id }] }) },
  watch_later_remove: { path: "/browse/edit_playlist", body: (id) => ({ playlistId: "WL", actions: [{ action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: id }] }) },
};
export async function pushAccount(input: { access_token: string; action: keyof typeof mutations; id: string; background?: boolean; egress?: string }): Promise<{ ok: true }> {
  const route = routeFor(input.egress); const mutation = mutations[input.action];
  if (!mutation) throw new YouTubeAccountError("bad_action", 400, "This YouTube account change is not supported.");
  const response = await (injectedSend ?? egressFetch)("youtube", `${API}${mutation.path}?prettyPrint=false`, { egress: route, method: "POST", headers: { Authorization: `Bearer ${input.access_token}`, "Content-Type": "application/json", "X-YouTube-Client-Name": "7", "X-YouTube-Client-Version": CLIENT.clientVersion, "User-Agent": USER_AGENT }, body: JSON.stringify({ context: { client: CLIENT }, ...mutation.body(input.id) }), background: input.background ?? false, maxRedirects: 0 });
  if (response.status === 401) throw new YouTubeAccountError("expired", 401, "YouTube refused the linked account token. Refresh it or link the account again.");
  if (!response.ok) throw new YouTubeAccountError("upstream_failed", 502, "YouTube did not apply this account change. Try again later.");
  let data: any; try { data = await response.json(); } catch { throw new YouTubeAccountError("upstream_partial", 502, "YouTube did not confirm this account change. Check the list and try again."); }
  if (!obj(data?.responseContext) || obj(data?.error)) throw new YouTubeAccountError("push_unconfirmed", 502, "YouTube did not confirm this account change. Check the list and try again.");
  return { ok: true };
}
