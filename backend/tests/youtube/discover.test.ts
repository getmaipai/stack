import { afterEach, expect, test } from 'bun:test';
import { app } from '@/app';
import { homeViewToken } from '@/lib/adultView';
import { guardedFetch } from '@/lib/requestGuard';
import { __setYouTubeBrowseForTests } from '@/routes/youtubeBrowse';
import { createYouTubeReader, findChannelHeader } from '@/youtube/reader';

const token = homeViewToken();
const post = (path: string, body: unknown, auth = true) => (guardedFetch((r) => app.fetch(r)) as (r: Request) => Promise<Response>)(new Request(`http://127.0.0.1:8770/stack/v1/youtube${path}`, { method: 'POST', headers: { host: '127.0.0.1:8770', 'content-type': 'application/json', ...(auth ? { 'x-maipai-home-token': token } : {}) }, body: JSON.stringify(body) }));
afterEach(() => { __setYouTubeBrowseForTests(null); });

const called: unknown[][] = [];
const reader = { route: 'direct', suggest: async (...a: unknown[]) => { called.push(['suggest', ...a]); return ['garden beds']; }, discover: async (...a: unknown[]) => { called.push(['discover', ...a]); return { items: [{ id: 'fixture0001', type: 'video', title: 'Fixture' }] }; } };

test('suggest and discover need the Home token and answer a child nothing without reading', async () => {
  __setYouTubeBrowseForTests({ readerFactory: (() => reader) as never });
  called.length = 0;
  expect((await post('/suggest', { query: 'gard' }, false)).status).toBe(401);
  expect(await (await post('/suggest', { query: 'gard' })).json()).toEqual({ suggestions: [] });
  expect(await (await post('/discover', { kind: 'popular' })).json()).toEqual({ items: [] });
  expect(called).toEqual([]);
  expect(await (await post('/suggest', { query: 'gard', audience: 'adult' })).json()).toEqual({ suggestions: ['garden beds'] });
  expect(((await (await post('/discover', { kind: 'trending', audience: 'adult' })).json()) as { items: unknown[] }).items).toHaveLength(1);
});

test('the reader asks only the suggest host, through the injected fetch, and refuses an unreadable reply', async () => {
  const asked: string[] = [];
  const ok = createYouTubeReader({ fetch: (async (input: string) => { asked.push(new URL(input).hostname); return new Response(JSON.stringify(['gard', ['garden', 'garden', ' gardening ', 3]])); }) as never });
  expect(await ok.suggest('gard')).toEqual(['garden', 'gardening']);
  expect(asked).toEqual(['suggestqueries-clients6.youtube.com']);
  const bad = createYouTubeReader({ fetch: (async () => new Response('<html>')) as never });
  await expect(bad.suggest('gard')).rejects.toMatchObject({ kind: 'transient' });
});

test('discover sends the view-count search and drops Shorts', async () => {
  const bodies: Array<{ query?: string; params?: string }> = [];
  const r = createYouTubeReader({ fetch: (async (input: Request | string, init?: RequestInit) => {
    const text = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
    if (text) bodies.push(JSON.parse(text));
    return new Response(JSON.stringify({ contents: [{ videoRenderer: { videoId: 'fixture0001', title: { simpleText: 'Long' } } }, { reelItemRenderer: { videoId: 'fixture0002', headline: { simpleText: 'Short' } } }] }), { headers: { 'content-type': 'application/json' } });
  }) as never });
  const page = await r.discover('popular');
  expect(page.items.map((i) => i.id)).toEqual(['fixture0001']);
  expect(bodies.some((b) => b.query === 'popular' && b.params === 'CAMSBAgDEAE=')).toBe(true);
});

test('a channel banner is kept from the header and named by has_banner', async () => {
  const id = 'UCfixture000000000000001';
  const found = findChannelHeader({ header: { pageHeaderRenderer: { pageTitle: 'Fernhill', content: { pageHeaderViewModel: { banner: { imageBannerViewModel: { image: { sources: [{ url: 'https://yt3.googleusercontent.com/banner', width: 1060 }] } } } } } } } });
  expect((found as { banner?: unknown }).banner).toEqual([{ url: 'https://yt3.googleusercontent.com/banner', width: 1060 }]);
  __setYouTubeBrowseForTests({ readerFactory: (() => ({ route: 'direct', channel: async () => ({ header: { id, title: 'Fernhill', banner: (found as { banner: unknown }).banner }, items: [] }) })) as never });
  expect(((await (await post('/channel', { id, audience: 'adult' })).json()) as { header: { has_banner: boolean } }).header.has_banner).toBe(true);
});
