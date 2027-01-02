import { createRoute, z } from '@hono/zod-openapi';
import { apiRouter } from '@maipai/core/src/openapi';
import type { AppEnv } from '@/types';
import { createStackYouTubeReader, youtubePlayCounts } from '@/youtube/stackReader';
import { addSession, getSession, rangeSource, sleepUntil, type RangeOptions, type Track } from '@/youtube/relay';
import { liveFetch, liveMaster, liveMediaPlaylist, onceForSession, openLive, type LiveOptions } from '@/youtube/liveRelay';
import { indexTrack, hlsMasterPlaylist, hlsMediaPlaylist } from '@/youtube/hls';
import { YouTubeReadError } from '@/youtube/errors';
import { log, sanitizeLogText } from '@/lib/log';
import { youtubeHevcLiveRoutes } from '@/routes/youtubeHevcLive';
import { listRoutes, listRules } from '@/egress/store';
import { serviceWall } from '@/egress/serviceWall/wall';
import { DIRECT } from '@/egress/types';
import { chooseYouTubeExit } from '@/egress/serviceWall/exits';

const ErrorSchema = z.object({ error: z.string(), code: z.string(), starts_at: z.string().optional() });
const create = createRoute({
  method: 'post', path: '/sessions', tags: ['YouTube'], summary: 'Create a resumable YouTube relay session',
  request: { body: { content: { 'application/json': { schema: z.object({ video: z.string().regex(/^[A-Za-z0-9_-]{11}$/), audience: z.enum(['adult', 'child']), egress: z.string().optional() }) } } } },
  responses: {
    201: { content: { 'application/json': { schema: z.object({ session: z.string(), expires_at: z.string(), duration: z.number().optional(), paid_promotion: z.boolean().optional(), live: z.boolean(), starts_in_ms: z.number().optional().openapi({ description: 'Milliseconds until the first byte can be read: the ads before the video, held as a browser would sit through them.' }), tracks: z.array(z.object({ id: z.string(), kind: z.enum(['video','audio','muxed']), mime: z.string(), codecs: z.string(), width: z.number().optional(), height: z.number().optional(), fps: z.number().optional(), bitrate: z.number().optional(), bytes: z.number(), language: z.string().optional(), label: z.string().optional(), default: z.boolean().optional(), original: z.boolean().optional() })) }) } }, description: 'Session created. Upstream addresses are private to the Stack.' },
    422: { content: { 'application/json': { schema: ErrorSchema } }, description: 'The video cannot be relayed.' },
  },
});
export const youtubeRoutes = apiRouter<AppEnv>();
youtubeRoutes.route('/', youtubeHevcLiveRoutes);
const exitStatus = createRoute({ method: 'get', path: '/exits', tags: ['YouTube'], summary: 'YouTube exit health and the exit each job uses now', responses: { 200: { content: { 'application/json': { schema: z.object({ exits: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(['home','vpn']), state: z.enum(['healthy','resting']), resting_until: z.string().nullable(), today: z.number(), share_used: z.number(), health: z.number(), signal: z.string().nullable() })), plays: z.object({ library: z.number(), backup: z.number() }).openapi({ description: 'Plays since start answered by the library alone, and plays that also needed the backup (a second request).' }), jobs: z.array(z.object({ job: z.string(), exit: z.string().nullable(), strict: z.boolean() })) }) } }, description: 'Current local YouTube exit status and job rules. Access follows the egress route reads. No request is sent.' } } });
youtubeRoutes.openapi(exitStatus, async (c) => {
  const routes = listRoutes();
  const stats = serviceWall().exits();
  const exits = stats.map((stat) => { const route = routes.find((entry) => entry.id === stat.exit); return { id: stat.exit, name: route?.name ?? (stat.exit === DIRECT ? 'direct' : stat.exit), kind: stat.exit === DIRECT ? 'home' as const : 'vpn' as const, state: stat.resting_until === null ? 'healthy' as const : 'resting' as const, resting_until: stat.resting_until === null ? null : new Date(stat.resting_until).toISOString(), today: stat.today, share_used: stat.share_used, health: stat.health, signal: stat.signal }; });
  // The exit each job would use right now, so a caller can see a move; null when nothing can take it.
  const jobs = (['youtube', 'youtube.save', 'youtube.check'] as const).map((job) => {
    try {
      const chosen = chooseYouTubeExit({ purpose: job, host: 'www.youtube.com', background: job !== 'youtube' });
      return { job, exit: chosen.route === DIRECT ? DIRECT : chosen.route.name, strict: chosen.strict };
    } catch {
      const own = listRules().find((entry) => entry.match.kind === 'purpose' && entry.match.purpose === job);
      return { job, exit: null, strict: own?.strict ?? false };
    }
  });
  return c.json({ exits, plays: youtubePlayCounts(), jobs }, 200);
});
let readerFactory = createStackYouTubeReader;
let rangeOptionsForTests: Partial<RangeOptions> = {};
export function __setYouTubeRouteDepsForTests(next: { readerFactory?: typeof createStackYouTubeReader; rangeOptions?: Partial<RangeOptions> } | null) {
  readerFactory = next?.readerFactory ?? createStackYouTubeReader;
  rangeOptionsForTests = next?.rangeOptions ?? {};
}

youtubeRoutes.openapi(create, async (c: any) => {
  const body = c.req.valid('json');
  try {
    const reader = readerFactory({ egress: body.egress, background: false });
    const parsed = await reader.streams(body.video, { audience: body.audience });
    const resolved = reader.route;
    if (parsed.live) {
      const manifest = (parsed as { hlsManifestUrl?: string }).hlsManifestUrl;
      if (!manifest) return c.json({ error: 'This live stream cannot be relayed. Try again once it has ended.', code: 'live' }, 422);
      const liveHls = await openLive(manifest, liveOptions(resolved, c.req.raw.signal));
      const expiresAt = Date.now() + 6 * 3600000;
      const session = addSession({ expiresAt, live: true, video: body.video, audience: body.audience, route: resolved, tracks: new Map(), notBefore: Date.now() + parsed.prerollMs, liveHls });
      const variants = [...liveHls.variants].map(([id, v]) => ({ id, kind: 'video' as const, mime: 'video/mp2t', codecs: v.codecs, ...(v.width ? { width: v.width, height: v.height } : {}), ...(v.fps ? { fps: v.fps } : {}), ...(v.bitrate ? { bitrate: v.bitrate } : {}), bytes: 0 }));
      return c.json({ session: session.id, expires_at: new Date(expiresAt).toISOString(), paid_promotion: parsed.paid_promotion, live: true, starts_in_ms: Math.max(0, session.notBefore - Date.now()), tracks: variants }, 201);
    }
    const expire = parsed.streams.map((s) => Number(new URL(s.url).searchParams.get('expire')) * 1000).filter((t) => Number.isFinite(t) && t > 0);
    const expiresAt = Math.min(Date.now() + 6 * 3600000, ...(expire.length ? expire.map((t) => t + 3600000) : [Date.now() + 6 * 3600000]));
    const notBefore = Date.now() + parsed.prerollMs;
    const tracks = new Map<string, Track>();
    const info = parsed.streams.map((stream, i) => {
      const id = String(stream.itag) + (i ? `-${i}` : ''); const audio = stream.mimeType.startsWith('audio/'); const video = stream.mimeType.startsWith('video/');
      tracks.set(id, { info: stream, source: rangeSource(stream, { ...rangeOptionsForTests, egress: resolved, notBefore, refresh: async () => (await reader.streams(body.video, { audience: body.audience })).streams.find((s) => s.itag === stream.itag && s.audioTrack?.id === stream.audioTrack?.id)! }) });
      return { id, kind: video && audio ? 'muxed' as const : video ? 'video' as const : 'audio' as const, mime: stream.mimeType, codecs: stream.codecs, ...(stream.width ? { width: stream.width } : {}), ...(stream.height ? { height: stream.height } : {}), ...(stream.fps ? { fps: stream.fps } : {}), ...(stream.bitrate ? { bitrate: stream.bitrate } : {}), bytes: stream.contentLength, ...(stream.language ? { language: stream.language } : {}), ...(stream.audioTrack?.displayName ? { label: stream.audioTrack.displayName } : {}), ...(stream.audioTrack?.audioIsDefault ? { default: true } : {}), ...(stream.original ? { original: true } : {}) };
    });
    const session = addSession({ expiresAt, duration: parsed.duration, live: false, video: body.video, audience: body.audience, route: resolved, tracks, notBefore });
    return c.json({ session: session.id, expires_at: new Date(expiresAt).toISOString(), duration: parsed.duration, paid_promotion: parsed.paid_promotion, live: false, starts_in_ms: Math.max(0, notBefore - Date.now()), tracks: info }, 201);
  } catch (error) { return failure(c, error); }
});

function liveOptions(egress: string | undefined, signal: AbortSignal): LiveOptions {
  return { egress, signal, allowUrl: rangeOptionsForTests.allowUrl, send: rangeOptionsForTests.send };
}

function failure(c: any, error: unknown): Response {
  if (error instanceof YouTubeReadError) { log('youtube route failed code=%s message=%s', sanitizeLogText(error.kind), sanitizeLogText(error.message)); return c.json({ error: error.message, code: error.kind, ...(error.startsAt ? { starts_at: error.startsAt } : {}) }, error.kind === 'transient' ? 503 : 422); }
  const code = typeof (error as any)?.code === 'string' ? (error as any).code : 'youtube_relay_failed';
  log('youtube route failed code=%s message=%s', sanitizeLogText(code), sanitizeLogText(error instanceof Error ? error.message : 'The Stack could not start this relay. Try again.'));
  return c.json({ error: error instanceof Error ? error.message : 'The Stack could not start this relay. Try again.', code }, (error as any)?.status || 503);
}
function range(value: string | undefined, length: number) {
  if (!value) return { start: 0, end: length - 1 };
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.trim()); if (!m) return null;
  let start: number, end: number;
  if (!m[1]) { const n = Number(m[2]); if (!n) return null; start = Math.max(0, length - n); end = length - 1; }
  else { start = Number(m[1]); end = m[2] ? Number(m[2]) : length - 1; }
  return start >= length || end < start ? null : { start, end: Math.min(end, length - 1) };
}
const trackRoute = createRoute({ method: 'get', path: '/sessions/{session}/tracks/{track}', tags: ['YouTube'], summary: 'Read a relayed track range', request: { params: z.object({ session: z.string(), track: z.string() }), headers: z.object({ range: z.string().optional() }) }, responses: { 200: { description: 'Complete track body' }, 206: { description: 'Requested byte range' }, 404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Session or track not found' }, 416: { description: 'Range not satisfiable' } } });
youtubeRoutes.openapi(trackRoute, async (c): Promise<any> => {
  const session = getSession(c.req.param('session'));
  if (session?.liveHls) {
    const m = /^(live-\d+)_s(\d+)$/.exec(c.req.param('track')); const url = m ? session.liveHls.variants.get(m[1]!)?.segments.get(Number(m[2])) : undefined;
    if (!url) return c.json({ error: 'That part of the live stream has passed. Go back to live.', code: 'not_found' }, 404);
    try {
      await sleepUntil(session.notBefore, c.req.raw.signal);
      const upstream = await onceForSession(session.liveHls, c.req.raw.signal, () => liveFetch(url, liveOptions(session.route, c.req.raw.signal)));
      return new Response(upstream.body, { status: 200, headers: { 'Content-Type': 'video/mp2t', ...(upstream.headers.get('content-length') ? { 'Content-Length': upstream.headers.get('content-length')! } : {}) } });
    } catch (error) { return failure(c, error); }
  }
  const track = session?.tracks.get(c.req.param('track')); if (!track) return c.json({ error: 'That relay session or track has expired. Create a new session.', code: 'not_found' }, 404);
  const r = range(c.req.header('range'), track.source.length); if (!r) return c.body(null, 416, { 'Content-Range': `bytes */${track.source.length}`, 'Accept-Ranges': 'bytes' });
  const partial = !!c.req.header('range'); return new Response(track.source.open(r.start, r.end, c.req.raw.signal), { status: partial ? 206 : 200, headers: { 'Content-Type': track.info.mimeType || 'application/octet-stream', 'Content-Length': String(r.end-r.start+1), 'Accept-Ranges': 'bytes', ...(partial ? { 'Content-Range': `bytes ${r.start}-${r.end}/${track.source.length}` } : {}) } });
});
const hlsMasterRoute = createRoute({ method: 'get', path: '/sessions/{session}/hls.m3u8', tags: ['YouTube'], summary: 'Get a relayed HLS master playlist', request: { params: z.object({ session: z.string() }) }, responses: { 200: { description: 'HLS master playlist' }, 404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Session or supported HLS tracks not found' } } });
youtubeRoutes.openapi(hlsMasterRoute, async (c) => {
  const s = getSession(c.req.param('session')); if (!s) return c.json({ error: 'That relay session expired. Create a new one.', code: 'not_found' }, 404);
  if (s.liveHls) return c.text(liveMaster(s.liveHls), 200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
  const hasOriginal = [...s.tracks.values()].some((t) => t.info.original);
  const videos = [...s.tracks.entries()].filter(([,t]) => t.info.codecs.includes('avc1') && (t.info.height ?? 0) <= 1080);
  const audios = [...s.tracks.entries()].filter(([,t]) => t.info.codecs.includes('mp4a'));
  if (!videos.length || !audios.length) return c.json({ error: 'This video has no supported HLS video and audio pair.', code: 'no_hls' }, 404);
  const indexedV = await Promise.all(videos.map(async ([id,t]) => [id, t.hls ?? await indexTrack('local', 'video', { fetch: (_, init) => serveIndexed(t, init, c.req.raw.signal), fps: t.info.fps, bitrate: t.info.bitrate })] as const));
  const indexedA = await Promise.all(audios.map(async ([id,t]) => [id, t.hls ?? await indexTrack('local', 'audio', { fetch: (_, init) => serveIndexed(t, init, c.req.raw.signal), bitrate: t.info.bitrate })] as const));
  indexedV.forEach(([id,h]) => { if (h) s.tracks.get(id)!.hls = h; }); indexedA.forEach(([id,h]) => { if (h) s.tracks.get(id)!.hls = h; });
  const vs = indexedV.filter((x): x is readonly [string, NonNullable<typeof x[1]>] => !!x[1]); const as = indexedA.filter((x): x is readonly [string, NonNullable<typeof x[1]>] => !!x[1]);
  if (!vs.length || !as.length) return c.json({ error: 'This video has no supported HLS video and audio pair.', code: 'no_hls' }, 404);
  const captions = [...new Map([...((s.transcripts ?? new Map()).values() as Iterable<any>)].map((t: any) => [String(t.language).toLowerCase(), t])).values()].map((t: any) => ({ uri: `subtitles/${encodeURIComponent(t.language)}.m3u8`, name: t.language, language: t.language }));
  return c.text(hlsMasterPlaylist({ videos: vs.map(([id,track]) => ({ track, uri: `hls/${id}.m3u8` })), audio: as.map(([id,track],i) => ({ track, uri: `hls/${id}.m3u8`, name: s.tracks.get(id)!.info.audioTrack?.displayName || `Audio ${i+1}`, language: s.tracks.get(id)!.info.language, isDefault: hasOriginal ? s.tracks.get(id)!.info.original === true : s.tracks.get(id)!.info.audioTrack?.audioIsDefault })), captions }), 200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
});
async function serveIndexed(track: Track, init: RequestInit, signal: AbortSignal) {
  const m = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range') || ''); if (!m) return new Response(null, { status: 416 });
  const start=Number(m[1]), end=Math.min(Number(m[2]), track.source.length - 1); if (start >= track.source.length || end < start) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${track.source.length}` } }); return new Response(track.source.open(start,end,signal), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${track.source.length}` } });
}
const hlsMediaRoute = createRoute({ method: 'get', path: '/sessions/{session}/hls/{file}', tags: ['YouTube'], summary: 'Get a relayed HLS media playlist', request: { params: z.object({ session: z.string(), file: z.string().openapi({ description: '`{track}.m3u8`' }) }) }, responses: { 200: { description: 'HLS media playlist' }, 404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Session, track, or supported playlist not found' } } });
youtubeRoutes.openapi(hlsMediaRoute, async (c) => {
  const s=getSession(c.req.param('session') ?? ''), id=(c.req.param('file') ?? '').replace(/\.m3u8$/, ''), t=s?.tracks.get(id);
  const variant = s?.liveHls?.variants.get(id);
  if (s && variant) {
    try { await sleepUntil(s.notBefore, c.req.raw.signal); return c.text(await onceForSession(s.liveHls!, c.req.raw.signal, () => liveMediaPlaylist(id, variant, liveOptions(s.route, c.req.raw.signal))), 200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); }
    catch (error) { return failure(c, error) as any; }
  }
  if (!s || !t) return c.json({error:'That HLS track is unavailable. Create a new session.',code:'not_found'},404);
  if (!t.hls) {
    const kind = t.info.codecs.includes('avc1') ? 'video' : t.info.codecs.includes('mp4a') ? 'audio' : null;
    if (!kind) return c.json({error:'This track has no supported HLS playlist.',code:'no_hls'},404);
    t.hls = (await indexTrack('local', kind, { fetch: (_, init) => serveIndexed(t, init, c.req.raw.signal), fps:t.info.fps, bitrate:t.info.bitrate })) ?? undefined;
  }
  if (!t.hls) return c.json({error:'This track has no supported HLS playlist.',code:'no_hls'},404);
  return c.text(hlsMediaPlaylist(t.hls, `../tracks/${id}`),200,{'Content-Type':'application/vnd.apple.mpegurl'});
});
