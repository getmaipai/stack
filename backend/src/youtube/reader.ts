import { createClient, DEFAULT_CLIENT, KIDS_CLIENT, type ReaderFetch } from './client.js';
import { classifyStatus, YouTubeReadError } from './errors.js';
import { parseChapters, parsePage, parseVideo, parseStoryboard, type Page } from './parsers.js';
import { parseStreams, prerollWaitMs } from './streams.js';

type Options = { fetch?: ReaderFetch; client?: string; kidsClient?: string; mintToken?: (videoId: string) => Promise<string> };
type ReadOptions = { signal?: AbortSignal; audience?: 'adult' | 'child'; continuation?: string; tab?: 'videos' | 'shorts' | 'playlists' | 'live'; filter?: 'all' | 'video' | 'short' | 'playlist' | 'channel'; safe?: 'strict' | 'off' };
const channelParams: Record<string, string> = { videos: 'EgZ2aWRlb3PyBgQKAjoA', shorts: 'EgZzaG9ydHPyBgUKA5oBAA==', live: 'EgdzdHJlYW1z8gYECgJ6AA==', playlists: 'EglwbGF5bGlzdHPyBgQKAkIA' };

export function createYouTubeReader(options: Options = {}) {
  const regular = options.client || DEFAULT_CLIENT; const kids = options.kidsClient || KIDS_CLIENT;
  const call = async (endpoint: string, body: Record<string, unknown>, read: ReadOptions = {}, player = false) => {
    if (!options.fetch) throw new YouTubeReadError('refused', 'YouTube reads require an injected fetch');
    const state: RequestState = {};
    const wrappedFetch = (async (input: Request | URL | string, init?: RequestInit) => {
      try {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const host = new URL(request.url).hostname;
        if (host !== 'www.youtube.com' && host !== 'youtubei.googleapis.com') throw new YouTubeReadError('refused', `Blocked unexpected YouTube host: ${host}`);
        const response = await options.fetch!(request, { ...init, signal: read.signal || init?.signal });
        state.response = { status: response.status, url: response.url || request.url, location: response.headers.get('location') || undefined };
        return response;
      } catch (error) { state.fetchError = error; throw error; }
    }) as ReaderFetch;
    let data: unknown;
    try {
      const client = await createClient(wrappedFetch, player && read.audience === 'child' ? kids : regular, read.safe === 'strict');
        const requestBody = { ...body, ...(player && options.mintToken && typeof body.videoId === 'string' ? await options.mintToken(body.videoId).then((poToken) => ({ serviceIntegrityDimensions: { poToken } })).catch(() => ({})) : {}), parse: false };
        const result = await client.actions.execute(endpoint, requestBody as any) as any;
      data = result.data;
    } catch (error) {
      throw classifyRequestError(error, state, 'YouTube');
    }
    assertRequestResponse(state, 'YouTube');
    if (!data || typeof data !== 'object') throw new YouTubeReadError('transient', 'Unreadable JSON response');
    const alertKind = findErrorAlert(data);
    if (alertKind) throw new YouTubeReadError(alertKind, `YouTube returned an error alert: ${alertKind}`);
    return data;
  };
  return {
    search: async (query: string, read: ReadOptions = {}): Promise<Page> => { const params: Record<string, string> = { video: 'EgIQAQ==', channel: 'EgIQAg==', playlist: 'EgIQAw==', short: 'EgIQCQ==' }; const selected = read.filter && read.filter !== 'all' ? params[read.filter] : undefined; return parsePage(await call('/search', { query, ...(selected ? { params: selected } : {}), ...(read.continuation ? { continuation: read.continuation } : {}) }, read)); },
    // What the search box would offer. It goes through the same injected fetch, so the service wall counts and paces it.
    suggest: async (query: string, read: ReadOptions = {}): Promise<string[]> => {
      if (!options.fetch) throw new YouTubeReadError('refused', 'YouTube reads require an injected fetch');
      let data: unknown;
      try {
        const response = await options.fetch(`https://suggestqueries-clients6.youtube.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(query)}`, { method: 'GET', signal: read.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        data = await response.json();
      } catch (error) { throw new YouTubeReadError('transient', `Suggestions could not be read: ${error instanceof Error ? error.message : 'unreadable reply'}`); }
      const list = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : null;
      if (!list) throw new YouTubeReadError('transient', 'Unreadable suggestions response');
      return [...new Set(list.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))].slice(0, 8);
    },
    // "Popular" is the most viewed of the week, "trending" the most viewed of the day: YouTube no longer has a trending page.
    discover: async (kind: 'popular' | 'trending', read: ReadOptions = {}): Promise<Page> => {
      const params = kind === 'popular' ? 'CAMSBAgDEAE=' : 'CAMSBAgCEAE=';
      const page = parsePage(await call('/search', { query: kind, params }, read));
      return { items: page.items.filter((item) => item.type === 'video' && item.short !== true) };
    },
    video: async (id: string, read: ReadOptions = {}) => { const parsed = parseVideo(await call('/player', { videoId: id }, read, true)); return { ...parsed, storyboards: parseStoryboard(parsed.storyboardSpec) }; },
    streams: async (id: string, read: ReadOptions = {}) => {
      const raw = await call('/player', { videoId: id }, read, true);
      const video = parseVideo(raw);
      // A live stream has no fixed files, only its playlist.
      const manifest = (raw as any)?.streamingData?.hlsManifestUrl;
      if (video.live) return { ...video, streams: [], prerollMs: prerollWaitMs((raw ?? {}) as Record<string, any>), ...(typeof manifest === 'string' && manifest ? { hlsManifestUrl: manifest } : {}) };
      const parsed = parseStreams(raw);
      return { ...video, streams: parsed.streams, prerollMs: parsed.prerollMs };
    },
    channel: async (id: string, read: ReadOptions = {}) => {
      const data: any = await call('/browse', read.continuation ? { continuation: read.continuation } : { browseId: id, params: channelParams[read.tab || 'videos'] }, read);
      const header = findChannelHeader(data);
      return { ...parsePage(data), header };
    },
    playlist: async (id: string, read: ReadOptions = {}): Promise<Page> => parsePage(await call('/browse', read.continuation ? { continuation: read.continuation } : { browseId: id.startsWith('VL') ? id : `VL${id}` }, read)),
    comments: async (id: string, read: ReadOptions = {}): Promise<Page> => {
      const data: any = await call('/next', read.continuation ? { continuation: read.continuation } : { videoId: id }, read);
      if (!read.continuation) { const token = findCommentContinuation(data); if (!token) return { items: [] }; const first = await call('/next', { continuation: token }, read); return parsePage(first); }
      return parsePage(data);
    },
    related: async (id: string, read: ReadOptions = {}): Promise<Page> => {
      const data = await call('/next', read.continuation ? { continuation: read.continuation } : { videoId: id }, read);
      const page = parsePage(data);
      if (read.continuation || !isWatchPage(data)) return page;
      return { ...page, altered: hasAlteredDisclosure(data) };
    },
    chapters: async (id: string, read: ReadOptions = {}) => parseChapters(await call('/next', { videoId: id }, read))
    ,heatmap: async (id: string, read: ReadOptions = {}) => parseHeatmap(await call('/next', { videoId: id }, read))
  };
}

function isWatchPage(raw: unknown): boolean {
  const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : undefined;
  return Boolean(root?.contents?.twoColumnWatchNextResults || root?.contents?.singleColumnWatchNextResults);
}

function hasAlteredDisclosure(raw: unknown): boolean {
  let found = false;
  const visit = (value: unknown): void => {
    if (found || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const node = value as Record<string, any>;
    // The header's field name is not pinned down, so any text inside the section counts.
    const section = node.howThisWasMadeSectionViewModel;
    if (section && JSON.stringify(section).toLowerCase().includes('altered or synthetic')) found = true;
    Object.values(node).forEach(visit);
  };
  visit(raw);
  return found;
}

export function parseHeatmap(raw: unknown): Array<{ start_s: number; end_s: number; value: number }> {
  const out: Array<{ start_s: number; end_s: number; value: number }> = [];
  const visit = (v: any): void => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach(visit); return; }
    const r = v.heatMarkerRenderer;
    if (r) { const start = Number(r.timeRangeStartMillis), dur = Number(r.markerDurationMillis), value = Number(r.heatMarkerIntensityScoreNormalized); if ([start,dur,value].every(Number.isFinite)) out.push({ start_s:start/1000,end_s:(start+dur)/1000,value }); }
    const entities = v.markersList?.markers ?? v.markersListRenderer?.markers ?? v.markersList;
    if (Array.isArray(entities)) for (const item of entities) { const e = item?.markersListEntity ?? item; const start=Number(e?.startMillis),dur=Number(e?.durationMillis),value=Number(e?.intensityScoreNormalized); if ([start,dur,value].every(Number.isFinite)) out.push({start_s:start/1000,end_s:(start+dur)/1000,value}); }
    Object.values(v).forEach(visit);
  };
  visit(raw); return out;
}

/** The limiter's refusals, our own host refusal and a cancel reach the caller unchanged. */
export function passThrough(error: unknown): boolean {
  if (error instanceof YouTubeReadError) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return error.name === 'AbortError' || error.name === 'EgressError' || (typeof code === 'string' && code.startsWith('service_'));
}

type RequestState = { response?: { status: number; url: string; location?: string }; fetchError?: unknown };

export function classifyRequestError(error: unknown, state: RequestState, service: string): Error {
  if (passThrough(error)) return error as Error;
  if (state.fetchError !== undefined) {
    if (passThrough(state.fetchError)) return state.fetchError as Error;
    return new YouTubeReadError('transient', 'Network request failed');
  }
  try { assertRequestResponse(state, service); } catch (classified) { return classified as Error; }
  return new YouTubeReadError('transient', `${service} request failed`);
}

export function assertRequestResponse(state: RequestState, service: string): void {
  const response = state.response;
  if (!response) return;
  if (/accounts\.google\.com\/.*sign_in/i.test(`${response.url} ${response.location || ''}`)) throw new YouTubeReadError('sign_in', `${service} redirected to sign in`);
  if (/\/sorry(?:\/|\?|$)/i.test(`${response.url} ${response.location || ''}`)) throw new YouTubeReadError('bot_check', `${service} returned a sorry block redirect`);
  const kind = classifyStatus(response.status);
  if (kind) throw new YouTubeReadError(kind, `Request failed with status ${response.status}`);
}

export function assertNoErrorAlert(data: unknown, service: string): void {
  const alertKind = findErrorAlert(data);
  if (alertKind) throw new YouTubeReadError(alertKind, `${service} returned an error alert: ${alertKind}`);
}

function findCommentContinuation(raw: unknown): string | undefined {
  let token: string | undefined;
  const visit = (v: unknown, inComments: boolean) => {
    if (token || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach((child) => visit(child, inComments)); return; }
    const o = v as Record<string, any>;
    // Only the comment section's token; the related videos have their own.
    const section = o.itemSectionRenderer?.sectionIdentifier === 'comment-item-section';
    if (inComments) token = o.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    Object.values(o).forEach((child) => visit(child, inComments || section));
  };
  visit(raw, false);
  return token;
}

function findErrorAlert(raw: unknown) {
  let kind: ReturnType<typeof classifyStatus>;
  const visit = (v: unknown) => {
    if (kind || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach(visit); return; }
    const o = v as Record<string, any>;
    for (const key of ['alertRenderer', 'alertWithButtonRenderer']) {
      const alert = o[key];
      if (alert && String(alert.type).toUpperCase() === 'ERROR') { kind = 'transient'; return; }
    }
    Object.values(o).forEach(visit);
  };
  visit(raw); return kind;
}

const plain = (v: any): string | undefined => typeof v === 'string' ? v : v?.content ?? v?.simpleText ?? v?.runs?.map((run: any) => run?.text ?? '').join('');

export function findChannelHeader(raw: unknown) {
  let header: Record<string, unknown> = {};
  const visit = (v: unknown) => { if (Array.isArray(v)) { v.forEach(visit); return; } if (!v || typeof v !== 'object') return; const o = v as Record<string, any>; for (const key of ['c4TabbedHeaderRenderer', 'pageHeaderRenderer', 'pageHeaderViewModel']) if (o[key]) { const h = o[key]; header = { id: h.channelId || h.pageId, title: h.title || h.pageTitle, description: h.description, subscribers: plain(h.subscriberCountText) ?? h.content?.metadata?.contentMetadataViewModel?.metadataRows?.flatMap((row: any) => row.metadataParts || []).map((part: any) => plain(part?.text)).find((value: any) => /subscribers?/i.test(value ?? '')), avatar: h.avatar?.thumbnails || h.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources, handle: h.vanityChannelUrl || h.handle, banner: h.banner?.thumbnails || h.banner?.imageBannerViewModel?.image?.sources || h.content?.pageHeaderViewModel?.banner?.imageBannerViewModel?.image?.sources }; } Object.values(o).forEach(visit); };
  visit(raw); return header;
}
