import { expect, test } from 'bun:test';
import { createYouTubeReader } from '../../src/youtube/reader.js';
import { app } from '@/app';
import { homeViewToken } from '@/lib/adultView';
import { guardedFetch } from '@/lib/requestGuard';
import { __setYouTubeBrowseForTests } from '@/routes/youtubeBrowse';

const headers = { 'content-type': 'application/json' };
const watch = (section?: unknown) => ({ contents: { twoColumnWatchNextResults: { results: { results: { contents: section ? [{ structuredDescriptionContentRenderer: { items: [section] } }] : [] } } } } });
const section = (header: string) => ({ howThisWasMadeSectionViewModel: { header: { content: header } } });
function fetchFixture(data: unknown) {
  return (async () => new Response(JSON.stringify(data), { status: 200, headers })) as unknown as typeof fetch;
}

test('related reports altered disclosure from its first watch page', async () => {
  const reader = createYouTubeReader({ fetch: fetchFixture(watch(section('Altered or synthetic content'))) });
  expect(await reader.related('fixture0001')).toMatchObject({ altered: true });
});

test('related finds the disclosure under a body header', async () => {
  const data = watch({ howThisWasMadeSectionViewModel: { bodyHeader: { content: 'Altered or synthetic content' } } });
  expect(await createYouTubeReader({ fetch: fetchFixture(data) }).related('fixture0001')).toMatchObject({ altered: true });
});

test('related reports false for a well-formed watch page without the disclosure', async () => {
  expect(await createYouTubeReader({ fetch: fetchFixture(watch()) }).related('fixture0001')).toMatchObject({ altered: false });
});

test('related omits altered on continuation pages and non-watch replies', async () => {
  const disclosed = watch(section('Altered or synthetic content'));
  expect(await createYouTubeReader({ fetch: fetchFixture(disclosed) }).related('fixture0001', { continuation: 'next-token' })).not.toHaveProperty('altered');
  expect(await createYouTubeReader({ fetch: fetchFixture({ contents: [] }) }).related('fixture0001')).not.toHaveProperty('altered');
});

test('related route returns altered', async () => {
  const token = homeViewToken();
  const page = { items: [{ id: 'fixture0001', type: 'video', title: 'Fixture' }], altered: true };
  __setYouTubeBrowseForTests({ readerFactory: (() => ({ route: 'direct', related: async () => page })) as any });
  try {
    const request = new Request('http://127.0.0.1:8770/stack/v1/youtube/related', { method: 'POST', headers: { host: '127.0.0.1:8770', 'content-type': 'application/json', 'x-maipai-home-token': token }, body: JSON.stringify({ video: 'fixture0001' }) });
    const response = await guardedFetch((r) => app.fetch(r))(request, null);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ altered: true });
  } finally { __setYouTubeBrowseForTests(null); }
});
