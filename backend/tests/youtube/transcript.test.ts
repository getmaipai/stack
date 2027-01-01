import { afterEach, expect, test } from 'bun:test';
import { app } from '@/app';
import { __setYouTubeExtrasForTests } from '@/routes/youtubeExtras';
import { addSession, resetRelayForTests, type RelaySession } from '@/youtube/relay';
import { makeTranscript, parseVtt } from '@/youtube/transcript';
import { hlsSubtitlePlaylist } from '@/youtube/hls';

const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHallo Welt\n';
const basicSession = (): RelaySession => ({ id: 's', expiresAt: Date.now() + 10_000, tracks: new Map(), notBefore: 0 });
const audioSession = (): RelaySession => {
  const session = basicSession();
  session.tracks.set('audio', { info: { itag: 2, mimeType: 'audio/mp4', codecs: 'mp4a.40.2', contentLength: 8, url: 'https://x.googlevideo.com/b' }, source: { length: 8, open: () => new Response(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])).body! } });
  return session;
};
const fetchVtt = (async () => new Response(vtt)) as any;

afterEach(() => { __setYouTubeExtrasForTests(null); resetRelayForTests(); });

test('WEBVTT parser reads cues and rejects non VTT', () => {
  expect(parseVtt(vtt)[0]?.text).toBe('Hallo Welt');
  expect(() => parseVtt('not subtitles')).toThrow();
});

test('rolling automatic captions remove repeated prior lines inside a cue', () => {
  const cues = parseVtt('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nGood morning\n\n00:00:02.000 --> 00:00:03.000\nGood morning everyone\n');
  expect(cues.map((cue) => cue.text)).toEqual(['Good morning', 'everyone']);
});

test('translation failure preserves source language and same primary language skips translation', async () => {
  const translate = async () => { throw new Error('offline'); };
  const source = [{ language: 'de', url: 'https://www.youtube.com/captions' }];
  const failed = await makeTranscript(basicSession(), source, 'en', { fetch: fetchVtt, translate });
  expect(failed.language).toBe('de');
  const samePrimary = await makeTranscript(basicSession(), [{ language: 'en-US', url: 'https://www.youtube.com/captions' }], 'en', { fetch: fetchVtt, translate });
  expect(samePrimary.language).toBe('en-US');
  expect(samePrimary.source).toBe('captions');
});

test('translation success labels translated text and keeps source timing', async () => {
  const transcript = await makeTranscript(basicSession(), [{ language: 'de', url: 'https://www.youtube.com/captions' }], 'en', { fetch: fetchVtt, translate: async () => ['Hello world'] });
  expect(transcript.language).toBe('en');
  expect(transcript.source).toBe('translation');
  expect(transcript.cues[0]?.start_s).toBe(1);
});

test('caption fetch parse failure retries yt-dlp captions before speech', async () => {
  let fallbacks = 0; let speech = false;
  const transcript = await makeTranscript(basicSession(), [{ language: 'de', url: 'https://www.youtube.com/broken' }], undefined, {
    fetch: (async (_service: string, url: string) => new Response(url.includes('/good') ? vtt : 'not vtt')) as any,
    fallbackCaptions: async () => { fallbacks++; return [{ language: 'en', url: 'https://www.youtube.com/good' }]; },
    transcribe: async () => { speech = true; return { language: 'und', cues: [] }; },
  });
  expect(fallbacks).toBe(1); expect(speech).toBe(false); expect(transcript).toMatchObject({ language: 'en', source: 'captions' });
});

test('caption block refuses without calling yt-dlp', async () => {
  let fallbacks = 0;
  await expect(makeTranscript(basicSession(), [{ language: 'en', url: 'https://www.youtube.com/captions' }], undefined, { fetch: (async () => new Response('', { status: 429 })) as any, fallbackCaptions: async () => { fallbacks++; return []; } })).rejects.toThrow(/429/);
  expect(fallbacks).toBe(0);
});

test('a fallback caption address outside the allowed hosts is never fetched', async () => {
  const seen: string[] = [];
  await expect(makeTranscript(basicSession(), [{ language: 'de', url: 'https://www.youtube.com/broken' }], undefined, { fetch: (async (_service: string, url: string) => { seen.push(url); return new Response('not vtt'); }) as any, fallbackCaptions: async () => [{ language: 'en', url: 'https://fixture.invalid/captions' }] })).rejects.toThrow(/unsupported host/);
  expect(seen).toHaveLength(1);
});

test('a caption tool that cannot be set up still leaves speech', async () => {
  const transcript = await makeTranscript(audioSession(), [], undefined, { fallbackCaptions: async () => { throw Object.assign(new Error('tool missing'), { code: 'tool_setup_failed' }); }, transcribe: async () => ({ language: 'en', cues: [] }) });
  expect(transcript.source).toBe('speech');
});

test('speech fallback uses the smallest mp4a track and reports its language', async () => {
  let read = false;
  const source = { length: 8, open: () => { read = true; return new Response(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])).body!; } };
  const session = basicSession();
  session.tracks.set('larger', { info: { itag: 1, mimeType: 'audio/mp4', codecs: 'mp4a.40.2', contentLength: 30, url: 'https://x.googlevideo.com/a' }, source: { ...source, length: 30 } });
  session.tracks.set('smallest', { info: { itag: 2, mimeType: 'audio/mp4', codecs: 'mp4a.40.2', contentLength: 8, url: 'https://x.googlevideo.com/b' }, source });
  const transcript = await makeTranscript(session, [], undefined, { transcribe: async () => ({ language: 'fr', cues: [{ start_s: 0, end_s: 1, text: 'Bonjour' }] }) });
  expect(read).toBe(true);
  expect(transcript).toMatchObject({ language: 'fr', source: 'speech' });
});

test('concurrent identical route transcript requests share one reader fetch', async () => {
  const session = addSession({ expiresAt: Date.now() + 10_000, video: 'abcdefghijk', audience: 'adult', route: 'route-one', tracks: new Map(), notBefore: 0 });
  let reads = 0;
  let captionFetches = 0;
  __setYouTubeExtrasForTests({ readerFactory: (() => ({ route: 'route-one', video: async () => { reads++; await Bun.sleep(10); return { captions: [{ language: 'de', url: 'https://www.youtube.com/captions' }] }; } })) as any, fetch: (async () => { captionFetches++; return new Response(vtt); }) as any });
  const requests = [1, 2].map(() => app.request(`/stack/v1/youtube/sessions/${session.id}/transcript`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) }));
  const replies = await Promise.all(requests);
  expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
  expect(reads).toBe(1);
  expect(captionFetches).toBe(1);
});

test('a route-level reader failure preserves its code and status', async () => {
  const session = addSession({ expiresAt: Date.now() + 10_000, video: 'abcdefghijk', audience: 'adult', tracks: new Map(), notBefore: 0 });
  __setYouTubeExtrasForTests({ readerFactory: (() => ({ route: 'direct', video: async () => { throw Object.assign(new Error('limited'), { code: 'queue_full', status: 429 }); } })) as any });
  const reply = await app.request(`/stack/v1/youtube/sessions/${session.id}/transcript`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(reply.status).toBe(429);
  expect(await reply.json()).toMatchObject({ code: 'queue_full' });
});

test('subtitle playlist is one VOD segment', () => {
  expect(hlsSubtitlePlaylist(10, 'en.vtt')).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
});

test('a rolling caption window keeps each line once', () => {
  const rolling = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\none\ntwo\n\n00:00:02.000 --> 00:00:03.000\ntwo\nthree\n';
  expect(parseVtt(rolling).map((cue) => cue.text)).toEqual(['one two', 'three']);
});
