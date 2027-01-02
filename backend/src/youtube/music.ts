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
  artist_id?: string;
  album_id?: string;
};

export type MusicAlbumEntry = { id: string; title: string; year?: string; explicit: boolean };
export type MusicArtistPage = { name: string; about?: string; songs: MusicTrack[]; albums: MusicAlbumEntry[] };
export type MusicAlbumPage = { title: string; artist?: string; year?: string; tracks: MusicTrack[] };

export const MUSIC_ARTIST_ID = /^UC[A-Za-z0-9_-]{22}$/;
export const MUSIC_ALBUM_ID = /^MPREb_[A-Za-z0-9_-]{5,40}$/;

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

const joined = (value: any): string | undefined => runs(value).map((run) => run?.text ?? '').join('').trim() || text(value);
const browseId = (run: any): string => run?.navigationEndpoint?.browseEndpoint?.browseId ?? '';
const yearOf = (value: any): string | undefined => runs(value).map((run) => run?.text).find((part) => typeof part === 'string' && /^(19|20)\d\d$/.test(part));

function thumbnails(row: any): string[] | undefined {
  const urls = visit(row, 'thumbnail')
    .flatMap((item) => Array.isArray(item?.thumbnails) ? item.thumbnails : [])
    .map((item) => item?.url)
    .filter((url): url is string => typeof url === 'string');
  return urls.length ? urls : undefined;
}

/** One song row, as search results, an artist's top songs and an album's track list all draw it. */
function listTracks(raw: unknown, limit: number): MusicTrack[] {
  const result: MusicTrack[] = [];
  const seen = new Set<string>();

  for (const row of visit(raw, 'musicResponsiveListItemRenderer')) {
    const id = row?.playlistItemData?.videoId ?? visit(row, 'watchEndpoint')[0]?.videoId;
    const title = text(row?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id) || !title || seen.has(id)) continue;
    const byline = runs(row?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text);
    const artist = typeof byline[0]?.text === 'string' ? byline[0].text : undefined;
    const album = byline.find(albumRun);
    const duration = [...byline, ...runs(row?.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text)].map((run) => run?.text).find(isDuration);
    const artistId = browseId(byline[0]);
    result.push({
      id,
      title,
      ...(artist ? { artist } : {}),
      ...(typeof album?.text === 'string' ? { album: album.text } : {}),
      ...(duration ? { duration } : {}),
      ...(thumbnails(row) ? { thumbnails: thumbnails(row) } : {}),
      explicit: isExplicit(row),
      ...(MUSIC_ARTIST_ID.test(artistId) ? { artist_id: artistId } : {}),
      ...(MUSIC_ALBUM_ID.test(browseId(album)) ? { album_id: browseId(album) } : {}),
    });
    seen.add(id);
    if (result.length === limit) break;
  }
  return result;
}

export function parseMusicSearch(raw: unknown): MusicTrack[] {
  if (!hasSearchContainer(raw)) throw new YouTubeReadError('transient', 'Unrecognized YouTube Music search response');
  return listTracks(raw, 25);
}

export function parseMusicArtist(raw: unknown): MusicArtistPage {
  const header = visit(raw, 'musicImmersiveHeaderRenderer')[0] ?? visit(raw, 'musicVisualHeaderRenderer')[0];
  const name = text(header?.title);
  if (!name) throw new YouTubeReadError('transient', 'Unrecognized YouTube Music artist response');
  const about = joined(header?.description) ?? joined(visit(raw, 'musicDescriptionShelfRenderer')[0]?.description);
  const albums: MusicAlbumEntry[] = [];
  const seen = new Set<string>();
  for (const item of visit(raw, 'musicTwoRowItemRenderer')) {
    const id = item?.navigationEndpoint?.browseEndpoint?.browseId;
    const title = text(item?.title);
    if (typeof id !== 'string' || !MUSIC_ALBUM_ID.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const year = yearOf(item?.subtitle);
    albums.push({ id, title, ...(year ? { year } : {}), explicit: isExplicit({ badges: item?.subtitleBadges }) });
    if (albums.length === 40) break;
  }
  const songs = listTracks(visit(raw, 'musicShelfRenderer')[0], 25).map((song) => ({ ...song, artist: song.artist ?? name }));
  return { name, ...(about ? { about: about.slice(0, 1200) } : {}), songs, albums };
}

export function parseMusicAlbum(raw: unknown): MusicAlbumPage {
  const header = visit(raw, 'musicResponsiveHeaderRenderer')[0] ?? visit(raw, 'musicDetailHeaderRenderer')[0];
  const title = text(header?.title);
  if (!title) throw new YouTubeReadError('transient', 'Unrecognized YouTube Music album response');
  const artist = text(header?.straplineTextOne) ?? runs(header?.subtitle).find((run) => MUSIC_ARTIST_ID.test(browseId(run)))?.text;
  const year = yearOf(header?.subtitle);
  // Album rows leave the artist and album columns empty; both come from the header.
  const tracks = listTracks(visit(raw, 'musicShelfRenderer')[0], 100).map((track) => ({ ...track, artist: track.artist ?? artist, album: title }));
  return { title, ...(artist ? { artist } : {}), ...(year ? { year } : {}), tracks };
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
    artist: async (id: string, audience: MusicAudience = 'child') => {
      if (!MUSIC_ARTIST_ID.test(id)) throw new YouTubeReadError('refused', 'Not a YouTube Music artist id');
      const page = parseMusicArtist(await call('/browse', { browseId: id }, audience));
      return audience === 'child' ? { ...page, about: undefined, songs: page.songs.filter((song) => !song.explicit), albums: page.albums.filter((album) => !album.explicit) } : page;
    },
    album: async (id: string, audience: MusicAudience = 'child') => {
      if (!MUSIC_ALBUM_ID.test(id)) throw new YouTubeReadError('refused', 'Not a YouTube Music album id');
      const page = parseMusicAlbum(await call('/browse', { browseId: id }, audience));
      return audience === 'child' ? { ...page, tracks: page.tracks.filter((track) => !track.explicit) } : page;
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
