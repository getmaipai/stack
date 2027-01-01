import { createRoute, z } from '@hono/zod-openapi';
import { apiRouter } from '@maipai/core/src/openapi';
import type { AppEnv } from '@/types';
import { createStackYouTubeReader } from '@/youtube/stackReader';
import { getSession, type RelaySession } from '@/youtube/relay';
import { StoryboardCache, storyboardLevels } from '@/youtube/storyboard';
import { makeTranscript, type Transcript } from '@/youtube/transcript';
import { hlsSubtitlePlaylist } from '@/youtube/hls';
import { YouTubeReadError } from '@/youtube/errors';
import { lookupSkips } from '@/youtube/skips';

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const VideoBody = z.object({ video: z.string().regex(/^[A-Za-z0-9_-]{11}$/), audience: z.enum(['adult', 'child']), egress: z.string().optional() });
type Reader = ReturnType<typeof createStackYouTubeReader>;
type Deps = { readerFactory?: typeof createStackYouTubeReader; cache?: StoryboardCache; fetch?: NonNullable<Parameters<typeof makeTranscript>[3]>['fetch']; transcribe?: NonNullable<Parameters<typeof makeTranscript>[3]>['transcribe']; translate?: NonNullable<Parameters<typeof makeTranscript>[3]>['translate']; fallbackCaptions?: NonNullable<Parameters<typeof makeTranscript>[3]>['fallbackCaptions']; skips?: typeof lookupSkips };
type ResolvedStoryboard = { video: string; levels: ReturnType<typeof storyboardLevels>; route: string; expiresAt: number };

export const youtubeExtrasRoutes = apiRouter<AppEnv>();
let readerFactory: typeof createStackYouTubeReader = createStackYouTubeReader;
let cache = new StoryboardCache();
let transcriptDeps: Pick<NonNullable<Parameters<typeof makeTranscript>[3]>, 'fetch' | 'transcribe' | 'translate'> = {};
let fallbackCaptionsDep: NonNullable<Parameters<typeof makeTranscript>[3]>['fallbackCaptions'];
let skipsLookup: typeof lookupSkips = lookupSkips;
const resolvedStoryboards = new Map<string, ResolvedStoryboard>();
const STORYBOARD_ID_TTL = 30 * 60_000;
const STORYBOARD_ID_LIMIT = 64;

export function __setYouTubeExtrasForTests(next: Deps | null): void {
  readerFactory = next?.readerFactory ?? createStackYouTubeReader;
  cache = next?.cache ?? new StoryboardCache();
  transcriptDeps = { fetch: next?.fetch, transcribe: next?.transcribe, translate: next?.translate };
  fallbackCaptionsDep = next?.fallbackCaptions;
  skipsLookup = next?.skips ?? lookupSkips;
  resolvedStoryboards.clear();
}

function failure(c: any, error: unknown): Response {
  if (error instanceof YouTubeReadError) return c.json({ error: error.message, code: error.kind }, error.kind === 'transient' ? 503 : 422);
  const code = typeof (error as any)?.code === 'string' ? (error as any).code : 'youtube_relay_failed';
  return c.json({ error: error instanceof Error ? error.message : 'The Stack could not start this relay. Try again.', code }, (error as any)?.status || 503);
}

function pruneStoryboards(): void {
  const now = Date.now();
  for (const [id, value] of resolvedStoryboards) if (value.expiresAt <= now) resolvedStoryboards.delete(id);
  while (resolvedStoryboards.size >= STORYBOARD_ID_LIMIT) resolvedStoryboards.delete(resolvedStoryboards.keys().next().value!);
}

const storyboardPost = createRoute({ method: 'post', path: '/storyboard', tags: ['YouTube'], summary: 'Resolve storyboard sheets and replay heat', request: { body: { content: { 'application/json': { schema: VideoBody } } } }, responses: { 200: { description: 'Storyboard level metadata and replay heat' }, 422: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Video read failed' } } });
youtubeExtrasRoutes.openapi(storyboardPost, async (c: any) => {
  const body = c.req.valid('json');
  try {
    const reader = readerFactory({ egress: body.egress, background: false });
    const video = await reader.video(body.video, { audience: body.audience });
    let heat: Array<{ start_s: number; end_s: number; value: number }> = [];
    try { heat = await reader.heatmap(body.video, { audience: body.audience }); }
    catch (error) {
      if (error instanceof YouTubeReadError && ['bot_check', 'sign_in'].includes(error.kind)) throw error;
      if (['queue_full', 'blocked', 'limiter', 'service_stopped', 'service_cap'].includes((error as any)?.code)) throw error;
    }
    pruneStoryboards();
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const levels = video.storyboards ?? [];
    resolvedStoryboards.set(id, { video: body.video, levels, route: reader.route, expiresAt: Date.now() + STORYBOARD_ID_TTL });
    return c.json({ id, duration: video.duration, levels: levels.map((level: any) => ({ width: level.width, height: level.height, count: level.count, columns: level.columns, rows: level.rows, interval_ms: level.interval, sheets: Math.ceil(level.count / (level.columns * level.rows)) })), heat }, 200);
  } catch (error) { return failure(c, error); }
});

const sheetGet = createRoute({ method: 'get', path: '/storyboard/{id}/{level}/{sheet}', tags: ['YouTube'], summary: 'Fetch one storyboard sheet', request: { params: z.object({ id: z.string(), level: z.coerce.number().int().min(0), sheet: z.coerce.number().int().min(0) }) }, responses: { 200: { description: 'Storyboard image bytes' }, 404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Sheet unavailable' } } });
youtubeExtrasRoutes.openapi(sheetGet, async (c: any) => {
  const { id, level, sheet } = c.req.valid('param');
  const resolved = resolvedStoryboards.get(id);
  if (!resolved || resolved.expiresAt <= Date.now()) {
    resolvedStoryboards.delete(id);
    return c.json({ error: 'That storyboard address expired. Resolve the video again.', code: 'not_found' }, 404);
  }
  try {
    const data = await cache.get(resolved.video, level, sheet, resolved.levels, resolved.route);
    return new Response(data, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600' } });
  } catch (error) { return failure(c, error); }
});

const transcriptPost = createRoute({ method: 'post', path: '/sessions/{session}/transcript', tags: ['YouTube'], summary: 'Create or read a session transcript', request: { params: z.object({ session: z.string() }), body: { content: { 'application/json': { schema: z.object({ language: z.string().optional() }) } } } }, responses: { 200: { description: 'Transcript cues' }, 404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Session missing' } } });
youtubeExtrasRoutes.openapi(transcriptPost, async (c: any) => {
  const session = getSession(c.req.param('session'));
  if (!session?.video || !session.audience) return c.json({ error: 'That relay session is missing or expired. Create a new session.', code: 'not_found' }, 404);
  const { language } = c.req.valid('json');
  const key = language?.toLowerCase() ?? '';
  const cached = session.transcripts?.get(key) as Transcript | undefined;
  if (cached) return c.json(cached, 200);
  const pending = session.transcriptPending ?? (session.transcriptPending = new Map());
  let work = pending.get(key) as Promise<Transcript> | undefined;
  if (!work) {
    work = (async () => {
      const reader = readerFactory({ egress: session.route, background: false });
      const video = await reader.video(session.video!, { audience: session.audience });
      const result = await makeTranscript(session, video.captions, language, { egress: session.route, ...transcriptDeps, fallbackCaptions: fallbackCaptionsDep ?? (async () => (await reader.captions?.(session.video!, { audience: session.audience })) ?? []) });
      session.transcripts?.set(key, result);
      session.transcripts?.set(result.language.toLowerCase(), result);
      return result;
    })();
    pending.set(key, work);
  }
  try { return c.json(await work, 200); }
  catch (error) { return failure(c, error); }
  finally { if (pending.get(key) === work) pending.delete(key); }
});

const skipsPost = createRoute({ method: 'post', path: '/skips', tags: ['YouTube'], summary: 'Look up optional video skip metadata', request: { body: { content: { 'application/json': { schema: z.object({ video: z.string().regex(/^[A-Za-z0-9_-]{11}$/), opaque_key: z.string().min(1).max(200), sponsorblock: z.boolean().default(false), dearrow: z.boolean().default(false), dislikes: z.boolean().default(false), egress: z.string().optional() }) } } } }, responses: { 200: { description: 'Optional segment, title and dislike metadata' }, 422: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Lookup failed' } } });
youtubeExtrasRoutes.openapi(skipsPost, async (c: any) => {
  const body = c.req.valid('json');
  try { const result = await skipsLookup(body.video, { sponsorblock: body.sponsorblock, dearrow: body.dearrow, dislikes: body.dislikes, egress: body.egress, opaqueKey: body.opaque_key }); return c.json(result, 200); }
  catch (error) { return failure(c, error); }
});

const subList = createRoute({ method: 'get', path: '/sessions/{session}/subtitles/{language}.m3u8', tags: ['YouTube'], summary: 'Get subtitle HLS playlist', request: { params: z.object({ session: z.string(), language: z.string() }) }, responses: { 200: { description: 'One segment VOD subtitle playlist' }, 404: { description: 'Transcript has not been made' } } });
youtubeExtrasRoutes.openapi(subList, (c) => {
  const session = getSession(c.req.param('session') ?? '');
  const language = c.req.param('language') ?? '';
  const transcript = session?.transcripts?.get(language.toLowerCase()) as Transcript | undefined;
  if (!session || !transcript) return c.json({ error: 'Create this transcript on the session first.', code: 'not_found' }, 404);
  return c.text(hlsSubtitlePlaylist(session.duration ?? 1, `${encodeURIComponent(transcript.language)}.vtt`), 200, { 'content-type': 'application/vnd.apple.mpegurl' });
});

const subVtt = createRoute({ method: 'get', path: '/sessions/{session}/subtitles/{language}.vtt', tags: ['YouTube'], summary: 'Get subtitle HLS segment', request: { params: z.object({ session: z.string(), language: z.string() }) }, responses: { 200: { description: 'WEBVTT subtitle segment' }, 404: { description: 'Transcript has not been made' } } });
youtubeExtrasRoutes.openapi(subVtt, (c) => {
  const session = getSession(c.req.param('session') ?? '');
  const language = c.req.param('language') ?? '';
  const transcript = session?.transcripts?.get(language.toLowerCase()) as Transcript | undefined;
  if (!session || !transcript) return c.json({ error: 'Create this transcript on the session first.', code: 'not_found' }, 404);
  const stamp = (seconds: number) => {
    const milliseconds = Math.max(0, Math.round(seconds * 1000));
    const hours = Math.floor(milliseconds / 3600000);
    const minutes = Math.floor(milliseconds / 60000) % 60;
    const wholeSeconds = Math.floor(milliseconds / 1000) % 60;
    const fraction = milliseconds % 1000;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}.${String(fraction).padStart(3, '0')}`;
  };
  const body = ['WEBVTT', 'X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000', '', ...transcript.cues.flatMap((cue) => [`${stamp(cue.start_s)} --> ${stamp(cue.end_s)}`, cue.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), ''])].join('\n');
  return c.text(body, 200, { 'content-type': 'text/vtt; charset=utf-8' });
});
