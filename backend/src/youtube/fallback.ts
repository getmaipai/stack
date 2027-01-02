import { startRelay, issueRelayToken } from "@/egress/relay";
import { defaultToolbox } from "@/media/tools";
import { spawnRunner, type Runner } from "@/media/run";
import { NoPlainAddressError, YouTubeReadError } from "./errors";
import { parsePage, parseStoryboard, type Page } from "./parsers";
import type { CaptionTrack } from "./transcript";
import { isOriginalAudio, MAX_PREROLL_MS, type YouTubeStreamInfo } from "./streams";
import { classifyChildBlock } from "@/media/childBlock";
import { serviceWall } from "@/egress/serviceWall/wall";
import { egressError } from "@/egress/types";
import { PLAYER_LADDER } from "./client";

type Read = { signal?: AbortSignal; audience?: "adult" | "child"; continuation?: string; tab?: "videos" | "shorts" | "playlists" | "live" };
type ReadWithToken = Read & { poToken?: string };
type Options = { route: string; exit: string; background: boolean; purpose?: string; runner?: Runner; toolPath?: () => Promise<string>; nodePath?: () => Promise<string>; onStatus?: (s: string) => void; startRelay?: typeof startRelay; issueRelayToken?: typeof issueRelayToken };
type AnyFn = (...args: any[]) => Promise<any>;
export function createYouTubeFallback(options: Options) {
 const runner = options.runner ?? spawnRunner;
 const run = async (kind: "video"|"channel"|"playlist"|"search"|"streams", input: string, read: ReadWithToken = {}): Promise<any> => {
  if (read.continuation) throw new YouTubeReadError("transient", "Continuation reads cannot use the web fetch fallback.");
  if (read.signal?.aborted) throw read.signal.reason ?? new Error("Cancelled.");
  const tool = options.toolPath ? await options.toolPath() : await defaultToolbox.path("yt-dlp", options.onStatus ?? (() => {}), read.signal);
  const node = options.nodePath ? await options.nodePath() : await defaultToolbox.path("node-runtime", options.onStatus ?? (() => {}), read.signal);
  const single = kind === "video" || kind === "streams";
  const clients = single || read.audience === "child" ? PLAYER_LADDER.backup[read.audience === "child" ? "child" : "adult"] : null;
  if (clients && clients.length > 1) serviceWall().charge({ host: "www.youtube.com", purpose: options.purpose ?? "youtube", exit: options.exit, background: options.background }, clients.length - 1);
  await (options.startRelay ?? startRelay)();
  const relay = (options.issueRelayToken ?? issueRelayToken)({ purpose: options.purpose ?? "youtube", egress: options.route, wallPurpose: options.purpose, background: options.background });
  const proxyEnv = { HTTP_PROXY: relay.proxyUrl, HTTPS_PROXY: relay.proxyUrl, ALL_PROXY: relay.proxyUrl, http_proxy: relay.proxyUrl, https_proxy: relay.proxyUrl, all_proxy: relay.proxyUrl, NO_PROXY: "", no_proxy: "" };
  const tab = read.tab === "live" ? "streams" : read.tab ?? "videos";
  const channelPath = input.startsWith("UC") ? `/channel/${encodeURIComponent(input)}/${tab}` : `/${encodeURIComponent(input)}/${tab}`;
  const playlistId = input.replace(/^VL/, "");
  const url = kind === "search" ? `ytsearch10:${input}` : single ? `https://www.youtube.com/watch?v=${encodeURIComponent(input)}` : kind === "channel" ? `https://www.youtube.com${channelPath}` : `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  const args = [tool, "--ignore-config", "--retries", "0", "--extractor-retries", "0", "--no-cache-dir", "--js-runtimes", `node:${node}`, "-J"];
  if (!single) args.push("--flat-playlist");
  if (clients) {
   args.push("--extractor-args", `youtube:${[`player_client=${clients.join(",")}`, read.poToken ? `po_token=${read.audience === "child" ? "web_embedded" : "web"}.player+${read.poToken}` : ""].filter(Boolean).join(";")}`);
  }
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
   if (result.code !== 0) throw Object.assign(new YouTubeReadError(/http error 403/i.test(result.stderr) ? "bot_check" : "transient", "The YouTube backup reader failed. Try again later."), { stderr: result.stderr });
   let data: any; try { data = JSON.parse(result.stdout); } catch { throw new YouTubeReadError("transient", "The YouTube backup reader returned unreadable data."); }
   if (kind === "streams") return mapStreams(data, input);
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
 const streams = (id: string, read: ReadWithToken = {}): Promise<any> => run("streams", id, read);
 return { wrap, captions, streams };
}

/** yt-dlp's formats as the reader's streams: only ones the relay can read in ranges (https, exact size). */
function mapStreams(data: any, id: string) {
 const live = !!data.is_live;
 const out = { id: data.id ?? id, title: data.title, channel: data.uploader, duration: data.duration as number | undefined, live, streams: [] as YouTubeStreamInfo[], prerollMs: 0 };
 const formats: any[] = Array.isArray(data.formats) ? data.formats : [];
 if (live) {
  const manifest = formats.find((f) => String(f?.protocol ?? "").startsWith("m3u8") && typeof f.manifest_url === "string")?.manifest_url;
  return manifest ? { ...out, hlsManifestUrl: manifest as string } : out;
 }
 const codec = (value: unknown) => (typeof value === "string" && value !== "none" ? value : "");
 out.streams = formats.filter((f) => f?.protocol === "https" && typeof f.url === "string" && !!f.url && Number.isSafeInteger(f.filesize) && ["mp4", "m4a", "webm"].includes(f.ext) && /^\d+(-\d+)?$/.test(String(f.format_id ?? ""))).map((f) => {
  const video = codec(f.vcodec); const audio = codec(f.acodec);
  const language = typeof f.language === "string" ? f.language : undefined;
  return { itag: parseInt(f.format_id, 10), mimeType: `${video ? "video" : "audio"}/${f.ext === "webm" ? "webm" : "mp4"}`, codecs: [video, audio].filter(Boolean).join(", "), ...(Number.isFinite(f.width) ? { width: f.width } : {}), ...(Number.isFinite(f.height) ? { height: f.height } : {}), ...(Number.isFinite(f.fps) ? { fps: f.fps } : {}), ...(Number.isFinite(f.tbr) ? { bitrate: Math.round(f.tbr * 1000) } : {}), contentLength: f.filesize, url: f.url, ...(language ? { language, audioTrack: { id: language, ...(typeof f.format_note === "string" ? { displayName: f.format_note } : {}), audioIsDefault: Number(f.language_preference) > 0 } } : {}), ...(language && (Number(f.language_preference) >= 10 || isOriginalAudio(f.url, f.format_note)) ? { original: true } : {}) };
 });
 if (!out.streams.length) throw new NoPlainAddressError({ totalFormats: formats.length, plainUrl: formats.filter((f) => !!f?.url).length, ciphered: 0, serverAbrStreamingUrl: false });
 const latest = Math.max(0, ...formats.map((f) => Number(f.available_at)).filter(Number.isFinite));
 out.prerollMs = Math.min(MAX_PREROLL_MS, Math.max(0, latest * 1000 - Date.now()));
 return out;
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
