import { afterEach, expect, test } from 'bun:test';
import { app } from '@/app';
import { __setYouTubeExtrasForTests } from '@/routes/youtubeExtras';
import { StoryboardCache, sheetAddress, storyboardLevels } from '@/youtube/storyboard';
import { parseHeatmap } from '@/youtube/reader';

afterEach(() => { __setYouTubeExtrasForTests(null); });

test('storyboard spec expands sheet addresses without exposing them in metadata', () => {
  const levels = storyboardLevels('https://i.ytimg.com/sb/$L/$N/$M.jpg?x=1|160#90#10#2#2#1000#default#sig');
  expect(levels).toHaveLength(1);
  expect(sheetAddress(levels[0]!, 2)).toContain('/0/default/2.jpg');
});

test('storyboard cache hits locally and evicts least recently used sheets', async () => {
  let calls = 0;
  const send = (async () => { calls++; return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } }); }) as any;
  const cache = new StoryboardCache(`/private/tmp/storyboard-test-${crypto.randomUUID()}`, 4, send);
  const levels = storyboardLevels('https://i.ytimg.com/sb/$L/$N/$M.jpg?x=1|160#90#3#1#1#1000#default#sig');
  await cache.get('abcdefghijk', 0, 0, levels);
  await cache.get('abcdefghijk', 0, 0, levels);
  expect(calls).toBe(1);
  await cache.get('abcdefghijk', 0, 1, levels);
  await cache.get('abcdefghijk', 0, 2, levels);
  await cache.get('abcdefghijk', 0, 0, levels);
  expect(calls).toBe(4);
});

test('heat parses renderer and marker entity forms', () => {
  expect(parseHeatmap({ a: { heatMarkerRenderer: { timeRangeStartMillis: 1000, markerDurationMillis: 2000, heatMarkerIntensityScoreNormalized: 0.7 } }, b: { markersList: [{ startMillis: 5000, durationMillis: 1000, intensityScoreNormalized: 0.4 }] } })).toHaveLength(2);
});

test('storyboard route grants access through a random opaque id and keeps failures mapped', async () => {
  let fetched = 0;
  const cache = new StoryboardCache(`/private/tmp/storyboard-route-${crypto.randomUUID()}`, 1024, (async () => { fetched++; return new Response(new Uint8Array([4]), { headers: { 'content-type': 'image/jpeg' } }); }) as any);
  __setYouTubeExtrasForTests({ cache, readerFactory: (() => ({ route: 'resolved-route', video: async () => ({ duration: 4, storyboards: storyboardLevels('https://i.ytimg.com/sb/$L/$N/$M.jpg?x=1|160#90#2#1#1#1000#default#sig') }), heatmap: async () => [] })) as any });
  const created = await app.request('/stack/v1/youtube/storyboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ video: 'abcdefghijk', audience: 'adult' }) });
  const payload = await created.json() as any;
  expect(payload.id).not.toBe('abcdefghijk');
  expect(payload.id.length).toBeGreaterThan(30);
  expect((await app.request(`/stack/v1/youtube/storyboard/${payload.id}/0/0`)).status).toBe(200);
  expect((await app.request('/stack/v1/youtube/storyboard/abcdefghijk/0/0')).status).toBe(404);
  expect(fetched).toBe(1);
});

test('storyboard metadata route preserves limiter errors', async () => {
  __setYouTubeExtrasForTests({ readerFactory: (() => ({ route: 'direct', video: async () => { throw Object.assign(new Error('limited'), { code: 'queue_full', status: 429 }); } })) as any });
  const response = await app.request('/stack/v1/youtube/storyboard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ video: 'abcdefghijk', audience: 'adult' }) });
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({ code: 'queue_full' });
});
