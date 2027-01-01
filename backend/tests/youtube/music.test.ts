import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { app } from '@/app';
import { homeViewToken } from '@/lib/adultView';
import { guardedFetch } from '@/lib/requestGuard';
import { __setYouTubeMusicForTests } from '@/routes/youtubeMusic';
import { createYouTubeReader } from '@/youtube/reader';
import { createYouTubeMusicClient, parseMusicRadio, parseMusicSearch } from '@/youtube/music';

const searchFixture = JSON.parse(readFileSync(new URL('./fixtures/music-search.json', import.meta.url), 'utf8'));
const radioFixture = JSON.parse(readFileSync(new URL('./fixtures/music-radio.json', import.meta.url), 'utf8'));
const token = homeViewToken();
function fake(replies: unknown[]) {
  const requests: { url: string; body: any }[] = [];
  const fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    requests.push({ url: request.url, body: JSON.parse(await request.clone().text()) });
    return new Response(JSON.stringify(replies.shift()), { headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const post = (path: string, body: unknown, auth = true) => guardedFetch((request) => app.fetch(request))(
  new Request(`http://127.0.0.1:8770/stack/v1/youtube${path}`, {
    method: 'POST',
    headers: { host: '127.0.0.1:8770', 'content-type': 'application/json', ...(auth ? { 'x-maipai-home-token': token } : {}) },
    body: JSON.stringify(body),
  }), null,
);

afterEach(() => __setYouTubeMusicForTests(null));

describe('YouTube Music reader', () => {
  test('parses search tracks, dedupes, skips bad rows, and retains metadata', () => {
    const tracks = parseMusicSearch(searchFixture);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({ id: 'JuniperSong', title: 'Window Light', artist: 'Mira Vale', album: 'Small Seasons', duration: '3:42', explicit: true });
    expect(tracks[1]).toMatchObject({ artist: 'Kai Rowan', duration: '1:07:05', explicit: false });
  });

  test('parses radio rows and continuation', () => {
    expect(parseMusicRadio(radioFixture)).toMatchObject({ items: [{ id: 'WillowSong1', artist: 'Mira Vale' }, { id: 'WillowSong2', artist: 'Kai Rowan' }], continuation: 'radio-next-token' });
  });

  test('recognizes empty search and continuation radio responses', () => {
    expect(parseMusicSearch({ contents: [{ musicShelfRenderer: { contents: [] } }] })).toEqual([]);
    expect(parseMusicRadio({ continuationContents: { playlistPanelContinuation: { contents: [], continuations: [] } } })).toEqual({ items: [] });
    expect(() => parseMusicRadio({ contents: [], continuations: [] })).toThrow();
  });

  test('sends exact request bodies and round trips continuation', async () => {
    const f = fake([searchFixture, radioFixture, { continuationContents: { playlistPanelContinuation: { contents: [], continuations: [] } } }]);
    const client = createYouTubeMusicClient({ fetch: f.fetch });
    await client.search('window light', 'adult');
    await client.radio('JuniperSong', undefined, 'adult');
    await client.radio('JuniperSong', 'radio-next-token', 'adult');
    expect(new URL(f.requests[0]!.url).hostname).toBe('music.youtube.com');
    expect(f.requests[0]?.body).toMatchObject({ query: 'window light', params: 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV',  });
    expect(f.requests[1]?.body).toMatchObject({ videoId: 'JuniperSong', playlistId: 'RDAMVMJuniperSong', params: 'wAEB', isAudioOnly: true, watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { hasPersistentPlaylistPanel: true, musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' } } });
    expect(f.requests[2]?.body).toMatchObject({ continuation: 'radio-next-token' });
  });

  test('sends only to the music hosts', async () => {
    const seen: string[] = [];
    const fetch = (async (input: Request | URL | string) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      seen.push(new URL(requestUrl).hostname);
      if (!['music.youtube.com', 'youtubei.googleapis.com'].includes(new URL(requestUrl).hostname)) {
        throw new Error('unexpected host reached injected fetch');
      }
      return new Response(JSON.stringify(searchFixture));
    }) as unknown as typeof globalThis.fetch;
    await createYouTubeMusicClient({ fetch }).search('fixture', 'adult');
    expect(seen.every((host) => host === 'music.youtube.com' || host === 'youtubei.googleapis.com')).toBe(true);
  });

  test('filters explicit tracks for child readers and fails closed on malformed badges', async () => {
    const malformed = structuredClone(searchFixture);
    malformed.contents[0].musicShelfRenderer.contents.push({ musicResponsiveListItemRenderer: { playlistItemData: { videoId: 'WillowSong3' }, flexColumns: [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Unknown badge' }] } } }, { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Juniper' }] } } }], badges: 'bad' } });
    const f = fake([malformed, malformed]);
    const client = createYouTubeMusicClient({ fetch: f.fetch });
    expect((await client.search('fixture')).map((track) => track.id)).toEqual(['JuniperTune']);
    expect((await client.search('fixture', 'adult')).map((track) => track.id)).toContain('JuniperSong');
  });

  test('passes limiter refusals through unchanged', async () => {
    const refusal = Object.assign(new Error('limited'), { code: 'service_stopped' });
    const fetch = (() => Promise.reject(refusal)) as unknown as typeof globalThis.fetch;
    await expect(createYouTubeMusicClient({ fetch }).search('fixture')).rejects.toBe(refusal);
  });

  test('music routes require the paired caller token and return the shaped response', async () => {
    const response = await post('/music/search', { query: 'fixture' }, false);
    expect(response.status).toBe(401);
    const reader = { musicSearch: async () => [{ id: 'JuniperTune', title: 'Blue Hour', explicit: false }, { id: 'JuniperSong', title: 'Window Light', explicit: true }] };
    __setYouTubeMusicForTests((() => reader) as any);
    const result = await post('/music/search', { query: 'fixture' });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ items: [{ id: 'JuniperTune', title: 'Blue Hour', explicit: false }] });
  });

  test('video reader keeps its existing non-music host set', async () => {
    const fetch = (async (input: Request | URL | string) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(['www.youtube.com', 'youtubei.googleapis.com']).toContain(new URL(url).hostname);
      return new Response(JSON.stringify({ contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [] } } } } }));
    }) as typeof globalThis.fetch;
    await createYouTubeReader({ fetch }).search('fixture');
  });
});
