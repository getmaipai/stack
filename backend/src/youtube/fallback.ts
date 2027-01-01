import { startRelay, issueRelayToken } from "@/egress/relay";
import { defaultToolbox } from "@/media/tools";
import { spawnRunner, type Runner } from "@/media/run";
import { YouTubeReadError } from "./errors";
import { parsePage, parseStoryboard, type Page } from "./parsers";
import type { CaptionTrack } from "./transcript";
import { classifyChildBlock } from "@/media/childBlock";
import { serviceWall } from "@/egress/serviceWall/wall";
import { egressError } from "@/egress/types";

type Read = { signal?: AbortSignal; audience?: "adult" | "child"; continuation?: string; tab?: "videos" | "shorts" | "playlists" | "live" };
type ReadWithToken = Read & { poToken?: string };
type Options = { route: string; exit: string; background: boolean; runner?: Runner; toolPath?: () => Promise<string>; onStatus?: (s: string) => void; startRelay?: typeof startRelay; issueRelayToken?: typeof issueRelayToken };
type AnyFn = (...args: any[]) => Promise<any>;
export function createYouTubeFallback(options: Options) {
 const runner = options.runner ?? spawnRunner;
 const run = async (kind: "video"|"channel"|"playlist"|"search", input: string, read: ReadWithToken = {}): Promise<any> => {
  if (read.continuation) throw new YouTubeReadError("transient", "Continuation reads cannot use the web fetch fallback.");
  if (read.signal?.aborted) throw read.signal.reason ?? new Error("Cancelled.");
  const tool = options.toolPath ? await options.toolPath() : await defaultToolbox.path("yt-dlp", options.onStatus ?? (() => {}), read.signal);
  await (options.startRelay ?? startRelay)();
  const relay = (options.issueRelayToken ?? issueRelayToken)({ purpose: "youtube", egress: options.route, background: options.background });
  const proxyEnv = { HTTP_PROXY: relay.proxyUrl, HTTPS_PROXY: relay.proxyUrl, ALL_PROXY: relay.proxyUrl, http_proxy: relay.proxyUrl, https_proxy: relay.proxyUrl, all_proxy: relay.proxyUrl, NO_PROXY: "", no_proxy: "" };
  const tab = read.tab === "live" ? "streams" : read.tab ?? "videos";
  const channelPath = input.startsWith("UC") ? `/channel/${encodeURIComponent(input)}/${tab}` : `/${encodeURIComponent(input)}/${tab}`;
  const playlistId = input.replace(/^VL/, "");
  const url = kind === "search" ? `ytsearch10:${input}` : kind === "video" ? `https://www.youtube.com/watch?v=${encodeURIComponent(input)}` : kind === "channel" ? `https://www.youtube.com${channelPath}` : `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  const args = [tool, "--ignore-config", "--retries", "0", "--extractor-retries", "0", "--no-cache-dir", "--js-runtimes", "node", "-J"];
  if (kind !== "video") args.push("--flat-playlist");
  if (read.audience === "child" || (kind === "video" && read.poToken)) args.push("--extractor-args", `youtube:${[read.audience === "child" ? "player_client=web_embedded" : "", read.poToken ? `po_token=${read.audience === "child" ? "web_embedded" : "web"}.player+${read.poToken}` : ""].filter(Boolean).join(";")}`);
  args.push("--proxy", relay.proxyUrl, url);
  try {
   const result = await runner(args, { signal: read.signal, env: proxyEnv, collectStdout: true });
   const refusal = relay.refusal();
   if (refusal) throw egressError("service_stopped", { message: refusal });
   if (result.aborted || read.signal?.aborted) throw new Error("Cancelled.");
   const block = classifyChildBlock(result.stderr);
   if (block) { const kind = block === "sign_in_wall" ? "sign_in" : "bot_check"; serviceWall().reportBlock("youtube", options.exit, block); throw new YouTubeReadError(kind, kind === "sign_in" ? "YouTube asked for a sign in. Add access in Home or try again later." : "YouTube asked the Stack to stop. Wait before trying again."); }
   if (result.code === 0) serviceWall().success("youtube", options.exit);
   else if (/http error 403/i.test(result.stderr)) serviceWall().reportBlock("youtube", options.exit, "http_403_fresh_address");
   else serviceWall().failure("youtube", options.exit);
   if (result.code !== 0) throw new YouTubeReadError(/http error 403/i.test(result.stderr) ? "bot_check" : "transient", "The YouTube backup reader failed. Try again later.");
   let data: any; try { data = JSON.parse(result.stdout); } catch { throw new YouTubeReadError("transient", "The YouTube backup reader returned unreadable data."); }
   if (kind === "video") return { id: data.id, title: data.title, channel: data.uploader, duration: data.duration, views: data.view_count, description: data.description, thumbnails: (data.thumbnails ?? []).map((t: any) => t.url).filter(Boolean), live: !!data.is_live, upcoming: !!data.release_timestamp && !data.is_live, isLive: !!data.is_live, isUpcoming: !!data.release_timestamp && !data.is_live, isLiveContent: !!data.live_status, category: data.categories?.[0], publishDate: data.upload_date, familySafe: undefined, madeForKids: undefined, captions: mapCaptions(data.subtitles, false).concat(mapCaptions(data.automatic_captions, true)), storyboardSpec: undefined, storyboards: parseStoryboard(undefined) };
   const entries = Array.isArray(data.entries) ? data.entries : [data];
   const raw = { entries: entries.map((v: any) => ({ videoRenderer: { videoId: v.id, title: v.title, shortBylineText: v.uploader, lengthText: v.duration_string, thumbnail: { thumbnails: v.thumbnails?.map((t: any) => ({ url: t.url })) } } })) };
   const page: Page = parsePage(raw);
   if (kind === "channel") return { ...page, header: { id: data.channel_id ?? input, title: data.channel ?? data.title, description: data.description, avatar: data.thumbnails?.map((t: any) => ({ url: t.url })), handle: data.channel_url } };
   return page;
  } finally { relay.revoke(); }
 };
 const wrap = (name: "video"|"channel"|"playlist"|"search", original: AnyFn, get: (args: any[]) => { input: string; read?: ReadWithToken }) => async (...args: any[]) => {
  try { return await original(...args); } catch (error) { if (!(error instanceof YouTubeReadError) || error.kind !== "transient") throw error; const { input, read } = get(args); if (read?.continuation) throw error; return run(name, input, read); }
 };
 /** Caption tracks read by yt-dlp directly, for when the library read has none or its caption address fails. */
 const captions = async (id: string, read: ReadWithToken = {}): Promise<CaptionTrack[]> => (await run("video", id, read)).captions;
 return { wrap, captions };
}

function mapCaptions(value: unknown, autoGenerated: boolean): CaptionTrack[] {
 const out: CaptionTrack[] = [];
 if (!value || typeof value !== "object") return out;
 for (const [language, tracks] of Object.entries(value as Record<string, unknown>)) {
  if (!Array.isArray(tracks)) continue;
  for (const track of tracks as any[]) { const url = typeof track?.url === "string" ? track.url : ""; if (!url || track.ext !== "vtt" || /[?&]tlang=/i.test(url) || language === "live_chat" || /live_chat/i.test(url)) continue; out.push({ language, url, autoGenerated }); }
 }
 return out;
}
