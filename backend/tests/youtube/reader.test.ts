import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createYouTubeReader } from '../../src/youtube/reader.js';
import { YouTubeReadError } from '../../src/youtube/errors.js';
import { parseChapters, parsePage, parseStoryboard, parseVideo } from '../../src/youtube/parsers.js';

const searchFixture = JSON.parse(readFileSync(new URL('./fixtures/search.json', import.meta.url), 'utf8'));
const playerFixture = JSON.parse(readFileSync(new URL('./fixtures/player.json', import.meta.url), 'utf8'));
const headers = { 'content-type': 'application/json' };
function fakeFetch(data: unknown, status = 200, url = 'https://youtubei.googleapis.com/youtubei/v1/search') {
  const requests: { url: string; body?: string; headers: Headers }[] = [];
  const fetcher = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    requests.push({ url: request.url, body: typeof init?.body === 'string' ? init.body : undefined, headers: new Headers(init?.headers || request.headers) });
    const response = new Response(JSON.stringify(data), { status, headers });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  }) as typeof fetch;
  return { fetcher, requests };
}

describe('youtube reader', () => {
  test('search parser handles exact renderer keys and skips malformed and unknown entries', () => {
    const raw = { contents: [{ videoRenderer: { videoId: 'fixture0001', title: { simpleText: 'Willow' } } }, { videoRenderer: { title: 'missing id' } }, { unknownVideoRenderer: { videoId: 'ignored' } }, { lockupViewModel: { contentId: 'playlist0001', contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST', metadata: { lockupMetadataViewModel: { title: { content: 'List' } } } } }, { shortsLockupViewModel: { onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'short0001' } } }, overlayMetadata: { primaryText: { content: 'Short' } } } }] };
    expect(parsePage(raw).items.map((item) => item.id)).toEqual(['fixture0001', 'playlist0001', 'short0001']);
  });
  test('browse fixture keeps counts and dates from video and channel rows', () => {
    const page = parsePage(searchFixture);
    expect(page.items.find((item) => item.id === 'fixture0001')).toMatchObject({ views: '1.2M views', published: '3 days ago' });
    expect(page.items.find((item) => item.id === 'grid000001')).toMatchObject({ views: '8K views', published: '1 week ago' });
    expect(page.items.find((item) => item.id === 'playlist0001')).toMatchObject({ views: '22K views', published: '2 months ago' });
    expect(page.items.find((item) => item.id === 'lockup00001')).toMatchObject({ views: '45K views', published: 'yesterday', author: 'Willow', duration: '4:12' });
    expect(page.items.find((item) => item.type === 'channel')).toMatchObject({ subscribers: '12K subscribers' });
  });
  test('player and storyboard fixtures preserve optional signals and valid levels', () => {
    const player = parseVideo(playerFixture);
    expect(player.title).toBe('Willow test'); expect(player.category).toBe('Education'); expect(player.publishDate).toBe('2026-12-31');
    expect(player.familySafe).toBe(true); expect(player.madeForKids).toBe(false); expect(player.captions).toHaveLength(1);
    expect(parseStoryboard(player.storyboardSpec)).toEqual([{ template: 'https://example.invalid/sb/0/default/$M.jpg&sigh=sig', width: 160, height: 90, count: 10, columns: 2, rows: 5, interval: 1000 }]);
  });
  test('channel, playlist, comment and chapter parsers cover current shapes', () => {
    const page = parsePage({ contents: [{ channelRenderer: { channelId: 'channel0001', title: { simpleText: 'Juniper' } } }, { playlistVideoRenderer: { videoId: 'video0001', title: { simpleText: 'Entry' } } }, { reelItemRenderer: { videoId: 'short0001', title: { simpleText: 'Reel' } } }, { commentRenderer: { commentId: 'comment0001', contentText: { simpleText: 'Hi' }, authorText: { simpleText: 'Willow' } } }, { frameworkUpdates: { entityBatchUpdate: { mutations: [{ payload: { commentEntityPayload: { properties: { commentId: 'comment0002', content: { content: 'Hello' }, author: { displayName: 'Juniper' } } } } }] } } }, { chapterRenderer: { title: { simpleText: 'Chapter' }, timeRangeStartMillis: 1200, thumbnail: { thumbnails: [{ url: 'https://example.invalid/ch.jpg' }] } } }, { macroMarkersListItemRenderer: { title: { simpleText: 'Marker' }, timeRangeStartMillis: 5000 } }, { bogusRenderer: { videoId: 'ignored' } }, { playlistVideoRenderer: { title: 'malformed' } }] });
    expect(page.items.map((item) => item.id)).toContain('comment0002');
    expect(page.items.filter((item) => item.id === 'video0001')).toHaveLength(1);
    const chapters = parseChapters({ contents: [
      { chapterRenderer: { title: { simpleText: 'Intro' }, timeRangeStartMillis: 0, thumbnail: { thumbnails: [{ url: 'https://example.invalid/intro.jpg' }] } } },
      { macroMarkersListItemRenderer: { title: { simpleText: 'Part 2' }, timeRangeStartMillis: 8000 } },
      { chapterRenderer: { timeRangeStartMillis: 'bad' } },
      { unknownChapterRenderer: { timeRangeStartMillis: 1 } }
    ] });
    expect(chapters).toEqual([{ title: 'Intro', startMs: 0, thumbnails: ['https://example.invalid/intro.jpg'] }, { title: 'Part 2', startMs: 8000, thumbnails: [] }]);
  });
  test('search titles with blocked-looking words remain ordinary content', async () => {
    const fixture = { contents: ['removed', 'login', 'live stream'].map((title, i) => ({ videoRenderer: { videoId: `fixture000${i + 1}`, title: { simpleText: title } } })) };
    expect((await createYouTubeReader({ fetch: fakeFetch(fixture).fetcher }).search('juniper')).items).toHaveLength(3);
  });
  test('no fetch refuses and never calls global fetch', async () => {
    const original = globalThis.fetch; globalThis.fetch = (() => { throw new Error('global used'); }) as unknown as typeof fetch;
    try { await expect(createYouTubeReader().search('juniper')).rejects.toMatchObject({ kind: 'refused' }); } finally { globalThis.fetch = original; }
  });
  test('selected client is sent in body and host is allowlisted, with one credential-free request', async () => {
    const fake = fakeFetch(playerFixture); const result = await createYouTubeReader({ fetch: fake.fetcher }).video('fixture0001', { audience: 'child', signal: new AbortController().signal });
    expect(result.title).toBe('Willow test'); expect(fake.requests).toHaveLength(1);
    expect(['www.youtube.com', 'youtubei.googleapis.com']).toContain(new URL(fake.requests[0]!.url).hostname);
    expect(JSON.parse(fake.requests[0]!.body!).context.client.clientName).toBe('WEB_EMBEDDED_PLAYER');
    const adult = fakeFetch(playerFixture); await createYouTubeReader({ fetch: adult.fetcher }).video('fixture0001');
    expect(JSON.parse(adult.requests[0]!.body!).context.client.clientName).toBe('WEB');
    expect(fake.requests[0]!.headers.has('cookie')).toBe(false); expect(fake.requests[0]!.headers.has('authorization')).toBe(false);
  });
  test('player token is bound in the player request body', async () => {
    const fake = fakeFetch(playerFixture);
    await createYouTubeReader({ fetch: fake.fetcher, mintToken: async (videoId) => `pot:${videoId}` }).video('fixture0001');
    expect(JSON.parse(fake.requests[0]!.body!).serviceIntegrityDimensions).toEqual({ poToken: 'pot:fixture0001' });
  });
  test('channel tabs, playlist prefix and comment continuation use one request each', async () => {
    const fake = fakeFetch({ contents: [] }); const reader = createYouTubeReader({ fetch: fake.fetcher });
    await reader.channel('fixture0001', { tab: 'shorts' }); await reader.playlist('playlist0001'); await reader.comments('fixture0001'); await reader.comments('fixture0001', { continuation: 'comment-token' });
    expect(fake.requests).toHaveLength(4);
    expect(JSON.parse(fake.requests[0]!.body!).params).toBe('EgZzaG9ydHPyBgUKA5oBAA==');
    expect(JSON.parse(fake.requests[1]!.body!).browseId).toBe('VLplaylist0001');
    expect(JSON.parse(fake.requests[3]!.body!)).toMatchObject({ continuation: 'comment-token' });
    expect(JSON.parse(fake.requests[3]!.body!).videoId).toBeUndefined();
  });
  test('comments take the comment section token, not the related one, then read the page', async () => {
    const more = (token: string) => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
    const first = { contents: [more('related-token'), { itemSectionRenderer: { sectionIdentifier: 'comment-item-section', contents: [more('comment-token')] } }] };
    expect((await createYouTubeReader({ fetch: fakeFetch(first).fetcher }).comments('fixture0001')).continuation).toBe('comment-token');
    const page = { frameworkUpdates: { entityBatchUpdate: { mutations: [{ payload: { commentEntityPayload: { properties: { commentId: 'comment0003', content: { content: 'Hi' } }, author: { displayName: 'willow' } } } }] } }, contents: [{ commentThreadRenderer: { replies: { commentRepliesRenderer: { contents: [more('reply-token')] } } } }, more('next-token')] };
    const result = await createYouTubeReader({ fetch: fakeFetch(page).fetcher }).comments('fixture0001', { continuation: 'comment-token' });
    expect(result.items).toEqual([{ id: 'comment0003', type: 'comment', text: 'Hi', author: 'willow' }]);
    expect(result.continuation).toBe('next-token');
  });
  test('a bot check or an age wall behind LOGIN_REQUIRED keeps its own kind', async () => {
    for (const [reason, kind] of [['Sign in to confirm you are not a bot', 'bot_check'], ['Sign in to confirm your age', 'age']] as const) {
      await expect(createYouTubeReader({ fetch: fakeFetch({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason } }).fetcher }).video('fixture0001')).rejects.toMatchObject({ kind });
    }
  });
  test('HTTP statuses map through the reader', async () => {
    for (const [status, kind] of [[429, 'bot_check'], [403, 'bot_check'], [401, 'sign_in'], [404, 'gone'], [410, 'gone'], [503, 'transient']] as const) {
      await expect(createYouTubeReader({ fetch: fakeFetch({}, status).fetcher }).search('willow')).rejects.toMatchObject({ kind });
    }
  });
  test('network, sorry redirect and limiter failures retain their meanings', async () => {
    const network = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    await expect(createYouTubeReader({ fetch: network }).search('willow')).rejects.toMatchObject({ kind: 'transient' });
    await expect(createYouTubeReader({ fetch: fakeFetch({}, 200, 'https://www.youtube.com/sorry/index').fetcher }).search('willow')).rejects.toMatchObject({ kind: 'bot_check' });
    const refusal = Object.assign(new Error('stopped'), { code: 'service_stopped' });
    await expect(createYouTubeReader({ fetch: (() => Promise.reject(refusal)) as unknown as typeof fetch }).search('willow')).rejects.toBe(refusal);
  });
  test('player playability errors classify from structured status only', async () => {
    for (const [status, kind] of [['LOGIN_REQUIRED', 'sign_in'], ['LIVE_STREAM_OFFLINE', 'live'], ['ERROR', 'gone']] as const) {
      await expect(createYouTubeReader({ fetch: fakeFetch({ playabilityStatus: { status } }).fetcher }).video('fixture0001')).rejects.toMatchObject({ kind });
    }
    expect(new YouTubeReadError('age', 'restricted').kind).toBe('age');
  });
});
