import { afterEach, expect, test } from 'bun:test';
import { rangeSource, addSession, getSession, resetRelayForTests } from '../../src/youtube/relay';
import { parseStreams } from '../../src/youtube/streams';
import type { YouTubeStreamInfo } from '../../src/youtube/streams';

afterEach(resetRelayForTests);
const info = (url = 'https://video.fixture.invalid/file?expire=9999999999'): YouTubeStreamInfo => ({ itag: 18, mimeType: 'video/mp4', codecs: 'avc1.64001f', contentLength: 12, url });

test('plain stream parsing drops cipher formats and bounds prereoll', () => {
  const result = parseStreams({ playabilityStatus: { status: 'OK' }, streamingData: { formats: [{ itag: 18, mimeType: 'video/mp4; codecs="avc1.64001f"', contentLength: '12', url: 'https://video.fixture.invalid/file' }, { itag: 9, signatureCipher: 'x', contentLength: '4' }] }, adSlots: [{ adSlotRenderer: { adSlotMetadata: { triggerEvent: 'SLOT_TRIGGER_EVENT_BEFORE_CONTENT', durationMilliseconds: 40000 } } }] });
  expect(result.streams).toHaveLength(1); expect(result.prerollMs).toBe(30000);
});

test('dropped local upstream response resumes at the next unread byte', async () => {
  const bytes = new TextEncoder().encode('hello world!'); const ranges: string[] = []; let calls = 0;
  const send = (async (_purpose: string, _url: string, opts: any) => {
    const value = String(opts.headers.Range); ranges.push(value); const m = /bytes=(\d+)-(\d+)/.exec(value)!; const start = Number(m[1]);
    calls++;
    const end = calls === 1 ? Math.min(Number(m[2]), start + 3) : Number(m[2]);
    return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } });
  }) as any;
  const source = rangeSource(info(), { send, maxRangeBytes: 12, idleTimeoutMs: 100, allowUrl: (url) => url.hostname === 'video.fixture.invalid' });
  const result = new Uint8Array(await new Response(source.open(0, 11)).arrayBuffer());
  expect(new TextDecoder().decode(result)).toBe('hello world!'); expect(ranges).toEqual(['bytes=0-11', 'bytes=4-11']);
});

test('sessions use opaque ids and expire', () => {
  const source = rangeSource(info(), { send: (async () => new Response(null)) as any });
  const s = addSession({ expiresAt: Date.now() + 1000, tracks: new Map([['18', { info: info(), source }]]), notBefore: Date.now() });
  expect(s.id).toMatch(/^[A-Za-z0-9_-]{43}$/); expect(getSession(s.id)?.tracks.size).toBe(1);
  expect(JSON.stringify({ session: s.id, bytes: 12 })).not.toContain('fixture.invalid');
});
