import { createClient, type ReaderFetch } from './client.js';
import { assertNoErrorAlert, assertRequestResponse, classifyRequestError } from './reader.js';
import { YouTubeReadError } from './errors.js';

export type MusicTrack = {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: string;
  thumbnails?: string[];
  explicit: boolean;
};

type MusicAudience = 'adult' | 'child';
type RequestState = { response?: { status: number; url: string; location?: string }; fetchError?: unknown };

function visit(value: unknown, key: string, out: any[] = []): any[] {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const child of value) visit(child, key, out);
    return out;
  }
  const object = value as Record<string, any>;
  if (object[key] && typeof object[key] === 'object') out.push(object[key]);
  for (const child of Object.values(object)) visit(child, key, out);
  return out;
}

function runs(value: any): any[] {
  return Array.isArray(value?.runs) ? value.runs : [];
}

function text(value: any): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value?.simpleText === 'string') return value.simpleText;
  const first = runs(value)[0]?.text;
  return typeof first === 'string' ? first : undefined;
}

function isDuration(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value);
}

function isExplicit(row: any): boolean {
  if (!Array.isArray(row?.badges)) return row?.badges !== undefined;
  return row.badges.some((badge: any) =>
    badge?.musicInlineBadgeRenderer?.icon?.iconType === 'MUSIC_EXPLICIT_BADGE' ||
    badge?.musicBadgeRenderer?.icon?.iconType === 'MUSIC_EXPLICIT_BADGE'
  );
}

function albumRun(run: any): boolean {
  return run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
    ?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_ALBUM';
}

function thumbnails(row: any): string[] | undefined {
  const urls = visit(row, 'thumbnail')
    .flatMap((item) => Array.isArray(item?.thumbnails) ? item.thumbnails : [])
    .map((item) => item?.url)
    .filter((url): url is string => typeof url === 'string');
  return urls.length ? urls : undefined;
}

export function parseMusicSearch(raw: unknown): MusicTrack[] {
  const rows = visit(raw, 'musicResponsiveListItemRenderer');
  if (!hasSearchContainer(raw)) throw new YouTubeReadError('transient', 'Unrecognized YouTube Music search response');
  const result: MusicTrack[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const id = row?.playlistItemData?.videoId ?? visit(row, 'watchEndpoint')[0]?.videoId;
    const title = text(row?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id) || !title || seen.has(id)) continue;
    const byline = runs(row?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text);
    const artist = typeof byline[0]?.text === 'string' ? byline[0].text : undefined;
    const album = byline.find(albumRun)?.text;
    const duration = byline.map((run) => run?.text).find(isDuration);
    result.push({
      id,
      title,
      ...(artist ? { artist } : {}),
      ...(typeof album === 'string' ? { album } : {}),
      ...(duration ? { duration } : {}),
      ...(thumbnails(row) ? { thumbnails: thumbnails(row) } : {}),
      explicit: isExplicit(row),
    });
    seen.add(id);
    if (result.length === 25) break;
  }
  return result;
}

function hasSearchContainer(raw: unknown): boolean {
  return visit(raw, 'musicShelfRenderer').length > 0 ||
    visit(raw, 'musicCardShelfRenderer').length > 0 ||
    visit(raw, 'tabbedSearchResultsRenderer').length > 0;
}

export function parseMusicRadio(raw: unknown): { items: MusicTrack[]; continuation?: string } {
  const rows = visit(raw, 'playlistPanelVideoRenderer');
  const recognized = visit(raw, 'playlistPanelRenderer').length > 0 ||
    visit(raw, 'playlistPanelContinuation').length > 0;
  if (!recognized) throw new YouTubeReadError('transient', 'Unrecognized YouTube Music radio response');
  const items: MusicTrack[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const id = row?.videoId;
    const title = text(row?.title);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id) || !title || seen.has(id)) continue;
    const artist = text(row?.shortBylineText) ?? text(row?.longBylineText);
    const duration = text(row?.lengthText);
    items.push({ id, title, ...(artist ? { artist } : {}), ...(isDuration(duration) ? { duration } : {}), explicit: isExplicit(row) });
    seen.add(id);
  }
  const continuation = visit(raw, 'nextRadioContinuationData')[0]?.continuation;
  return { items, ...(typeof continuation === 'string' ? { continuation } : {}) };
}

export function createYouTubeMusicClient(options: { fetch?: ReaderFetch } = {}) {
  const call = async (endpoint: string, body: Record<string, unknown>, audience: MusicAudience) => {
    if (!options.fetch) throw new YouTubeReadError('refused', 'YouTube Music reads require an injected fetch');
    const state: RequestState = {};
    const wrappedFetch = (async (input: Request | URL | string, init?: RequestInit) => {
      try {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const host = new URL(request.url).hostname;
        if (host !== 'music.youtube.com' && host !== 'youtubei.googleapis.com') {
          throw new YouTubeReadError('refused', `Blocked unexpected YouTube Music host: ${host}`);
        }
        const response = await options.fetch!(request, { ...init, signal: request.signal || init?.signal });
        state.response = {
          status: response.status,
          url: response.url || request.url,
          location: response.headers.get('location') || undefined,
        };
        return response;
      } catch (error) {
        state.fetchError = error;
        throw error;
      }
    }) as ReaderFetch;

    try {
      const client = await createClient(wrappedFetch, 'MUSIC', audience === 'child');
      const musicEndpoint = new URL(`/youtubei/${client.session.api_version}${endpoint}`, 'https://music.youtube.com');
      const result = await client.actions.execute(endpoint, { ...body, override_endpoint: musicEndpoint, parse: false } as any) as any;
      assertRequestResponse(state, 'YouTube Music');
      const data = result?.data ?? result;
      if (!data || typeof data !== 'object') throw new YouTubeReadError('transient', 'Unreadable JSON response');
      assertNoErrorAlert(data, 'YouTube Music');
      return data;
    } catch (error) {
      throw classifyRequestError(error, state, 'YouTube Music');
    }
  };

  return {
    search: async (query: string, audience: MusicAudience = 'child') => {
      const tracks = parseMusicSearch(await call('/search', { query, params: 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV' }, audience));
      return audience === 'child' ? tracks.filter((track) => !track.explicit) : tracks;
    },
    radio: async (videoId: string, continuation?: string, audience: MusicAudience = 'child') => {
      const body = continuation ? { continuation } : {
        videoId,
        playlistId: `RDAMVM${videoId}`,
        params: 'wAEB',
        isAudioOnly: true,
        watchEndpointMusicSupportedConfigs: {
          watchEndpointMusicConfig: { hasPersistentPlaylistPanel: true, musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
        },
      };
      const page = parseMusicRadio(await call('/next', body, audience));
      return audience === 'child' ? { ...page, items: page.items.filter((track) => !track.explicit) } : page;
    },
  };
}
