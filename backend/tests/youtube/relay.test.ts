// YT-RELAY-01. A local server stands in for the video host, reached as an egress proxy so the real door and service
// wall run. No test here sends anything outside this computer.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { app } from '@/app';
import { db } from '@/db';
import { egressRoutes, egressRules } from '@/db/schema';
import { createRoute, getRoute, putRule, __resetEgressForTests } from '@/egress/store';
import { addFixtureHost, resetFixtureHosts } from '@/egress/serviceWall/hosts';
import { resetServiceWallForTests, serviceWall } from '@/egress/serviceWall/wall';
import { homeViewToken } from '@/lib/adultView';
import { guardedFetch } from '@/lib/requestGuard';
import { __setYouTubeRouteDepsForTests } from '@/routes/youtube';
import { rangeSource, resetRelayForTests, type RangeOptions } from '../../src/youtube/relay';
import { parseStreams, type YouTubeStreamInfo } from '../../src/youtube/streams';

const HOST = 'video.relay.fixture.invalid';
const OTHER = 'other.relay.fixture.invalid';
const bytes = new Uint8Array(400).map((_, i) => i % 251);
type Handler = (start: number, end: number, url: URL, request: Request) => Response | Promise<Response>;

let proxy: ReturnType<typeof Bun.serve>;
let handler: Handler;
let seen: Array<{ host: string; range: string }> = [];
let routeName = '';
let count = 0;

const partial = (start: number, end: number, body: Uint8Array | ReadableStream<Uint8Array>, total = bytes.length) =>
  new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${total}` } });
const whole: Handler = (start, end) => partial(start, end, bytes.slice(start, end + 1));
const info = (over: Partial<YouTubeStreamInfo> = {}): YouTubeStreamInfo =>
  ({ itag: 18, mimeType: 'video/mp4', codecs: 'avc1.64001f', contentLength: bytes.length, url: `http://${HOST}/v?expire=9999999999`, ...over });
const options = (over: Partial<RangeOptions> = {}): RangeOptions =>
  ({ egress: routeName, allowUrl: (url) => url.hostname === HOST, connectTimeoutMs: 2000, idleTimeoutMs: 2000, ...over });
const read = async (source: ReturnType<typeof rangeSource>, start = 0, end = bytes.length - 1) =>
  new Uint8Array(await new Response(source.open(start, end)).arrayBuffer());

/** Send `n` bytes, then break the connection. */
const drop = (start: number, end: number, n: number): Response => {
  let sent = false;
  return partial(start, end, new ReadableStream({
    async pull(controller) {
      if (!sent) { sent = true; controller.enqueue(bytes.slice(start, start + n)); return; }
      await Bun.sleep(20);
      controller.error(new Error('fixture dropped the connection'));
    },
  }));
};

beforeEach(() => {
  __resetEgressForTests(); resetServiceWallForTests(); resetRelayForTests();
  db.delete(egressRules).run(); db.delete(egressRoutes).run();
  addFixtureHost(HOST, 'youtube', 'stream'); addFixtureHost(OTHER, 'youtube', 'stream');
  seen = []; handler = whole;
  proxy = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 60,
    fetch(request) {
      const url = new URL(request.url);
      const range = request.headers.get('range') ?? '';
      seen.push({ host: url.hostname, range });
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      return handler(Number(m?.[1] ?? 0), Number(m?.[2] ?? bytes.length - 1), url, request);
    },
  });
  routeName = `relay-${++count}`;
  createRoute({ name: routeName, url: `http://127.0.0.1:${proxy.port}` });
});

afterEach(() => {
  proxy.stop(true); resetFixtureHosts(); __resetEgressForTests(); resetServiceWallForTests(); resetRelayForTests();
  __setYouTubeRouteDepsForTests(null);
});

describe('range reads', () => {
  test('a dropped connection resumes and the bytes are identical', async () => {
    handler = (start, end, url, request) => (seen.length === 1 ? drop(start, end, 100) : whole(start, end, url, request));
    expect(await read(rangeSource(info(), options()))).toEqual(bytes);
    expect(seen.map((s) => s.range)).toEqual(['bytes=0-399', 'bytes=100-399']);
  });

  test('a stream longer than 30 seconds arrives whole after a dropped connection', async () => {
    const started = Date.now();
    handler = (start, end) => {
      const first = seen.length === 1;
      let at = start;
      return partial(start, end, new ReadableStream({
        async pull(controller) {
          await Bun.sleep(1000);
          if (first && at >= 160) { controller.error(new Error('fixture dropped the connection')); return; }
          controller.enqueue(bytes.slice(at, at + 12));
          at += 12;
          if (at > end) controller.close();
        },
      }));
    };
    expect(await read(rangeSource(info(), options({ idleTimeoutMs: 5000 })))).toEqual(bytes);
    expect(Date.now() - started).toBeGreaterThan(30_000);
    expect(seen).toHaveLength(2);
  }, 70_000);

  test('a stalled body resumes after the idle timeout', async () => {
    handler = (start, end, url, request) => (seen.length === 1
      ? partial(start, end, new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 50)); } }))
      : whole(start, end, url, request));
    expect(await read(rangeSource(info(), options({ idleTimeoutMs: 200 })))).toEqual(bytes);
    expect(seen[1]!.range).toBe('bytes=50-399');
  });

  test('a connect timeout is tried once more', async () => {
    handler = async (start, end, url, request) => {
      if (seen.length === 1) await Bun.sleep(4000);
      return whole(start, end, url, request);
    };
    // The limit also covers the try that must answer, and reaching a local server can take over 200 ms on a loaded computer.
    expect(await read(rangeSource(info(), options({ connectTimeoutMs: 1500 })))).toEqual(bytes);
    expect(seen).toHaveLength(2);
  });

  test('two attempts with no bytes fail, with no third request', async () => {
    handler = (start, end) => partial(start, end, new Uint8Array(0));
    await expect(read(rangeSource(info(), options()))).rejects.toThrow('no bytes twice');
    expect(seen).toHaveLength(2);
  });

  test('a 403 on an expired address gets one fresh address', async () => {
    handler = (start, end, url, request) => (url.pathname === '/old' ? new Response(null, { status: 403 }) : whole(start, end, url, request));
    let fresh = 0;
    const source = rangeSource(info({ url: `http://${HOST}/old?expire=1` }), options({ refresh: async () => { fresh += 1; return info(); } }));
    expect(await read(source)).toEqual(bytes);
    expect(fresh).toBe(1);
    expect(seen).toHaveLength(2);
  });

  for (const status of [403, 429]) {
    test(`a ${status} on a live address is not retried or refreshed`, async () => {
      handler = () => new Response(null, { status });
      let fresh = 0;
      const source = rangeSource(info(), options({ refresh: async () => { fresh += 1; return info(); } }));
      await expect(read(source)).rejects.toThrow();
      expect(fresh).toBe(0);
      expect(seen).toHaveLength(1);
    });
  }

  test('a redirect to an allowed host is followed', async () => {
    handler = (start, end, url, request) => (url.pathname === '/v'
      ? new Response(null, { status: 302, headers: { Location: `http://${HOST}/moved` } })
      : whole(start, end, url, request));
    expect(await read(rangeSource(info(), options()))).toEqual(bytes);
    expect(seen).toHaveLength(2);
  });

  test('a redirect to another host is refused and nothing is sent there', async () => {
    handler = () => new Response(null, { status: 302, headers: { Location: `http://${OTHER}/v` } });
    await expect(read(rangeSource(info(), options()))).rejects.toThrow('not allowed');
    expect(seen.map((s) => s.host)).toEqual([HOST]);
  });

  test('by default only https googlevideo addresses are sent', async () => {
    const source = rangeSource(info(), { egress: routeName });
    await expect(read(source)).rejects.toThrow('not allowed');
    expect(seen).toHaveLength(0);
  });

  test('cancel reaches the server', async () => {
    let cancelled!: () => void;
    const gone = new Promise<void>((resolve) => { cancelled = resolve; });
    handler = (start, end, _url, request) => {
      request.signal.addEventListener('abort', () => cancelled());
      return partial(start, end, new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 10)); }, cancel() { cancelled(); } }));
    };
    const reader = rangeSource(info(), options()).open(0, 399).getReader();
    await reader.read();
    await reader.cancel();
    await gone;
  });
});

test('stream parsing drops cipher formats and caps the preroll wait', () => {
  const result = parseStreams({
    playabilityStatus: { status: 'OK' },
    streamingData: { formats: [{ itag: 18, mimeType: 'video/mp4; codecs="avc1.64001f"', contentLength: '12', url: `http://${HOST}/v` }, { itag: 9, signatureCipher: 'x', contentLength: '4' }] },
    adSlots: [{ adSlotRenderer: { adSlotMetadata: { triggerEvent: 'SLOT_TRIGGER_EVENT_BEFORE_CONTENT' }, fulfillmentContent: { fulfilledLayout: { playerBytesAdLayoutRenderer: { renderingContent: { instreamVideoAdRenderer: { playerVars: 'length_seconds=90' } } } } } } }],
  });
  expect(result.streams).toHaveLength(1);
  expect(result.prerollMs).toBe(60000);
});

// A fragmented MP4 built by hand (ftyp, moov, sidx, segments), as in hls.test.ts.
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const u8 = (...v: number[]) => new Uint8Array(v);
const zero = (n: number) => new Uint8Array(n);
const u16 = (v: number) => u8(v >> 8, v & 255);
const u32 = (v: number) => u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const box = (type: string, ...body: Uint8Array[]) => {
  const payload = cat(zero(0), ...body);
  return cat(u32(payload.length + 8), new TextEncoder().encode(type), payload);
};
const avc1 = box('avc1', zero(24), u16(1280), u16(720), zero(50), box('avcC', u8(1, 0x64, 0x00, 0x28, 0xff)));
const mp4a = box('mp4a', zero(16), u16(2), zero(10), box('esds', zero(4), u8(0x03, 25, 0, 1, 0), u8(0x04, 17, 0x40), zero(12), u8(0x05, 2, 0x12, 0x10)));
const movie = (entry: Uint8Array) => cat(
  box('ftyp', zero(8)),
  box('moov', box('trak', box('mdia', box('minf', box('stbl', box('stsd', zero(4), u32(1), entry)))))),
  box('sidx', u8(0, 0, 0, 0), u32(1), u32(1000), u32(0), u32(0), u16(0), u16(1), u32(40), u32(4000), u32(0x90000000)),
  zero(40),
);

describe('routes', () => {
  const files: Record<string, Uint8Array> = { '/video': movie(avc1), '/audio': movie(mp4a) };
  const post = (headers: Record<string, string>) => app.request('/stack/v1/youtube/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ video: 'abcdefghijk', audience: 'adult' }),
  });

  beforeEach(() => {
    handler = (start, end, url) => {
      const file = files[url.pathname]!;
      const last = Math.min(end, file.length - 1);
      return partial(start, last, file.slice(start, last + 1), file.length);
    };
    const streams = [
      info({ itag: 136, codecs: 'avc1.640028', width: 1280, height: 720, contentLength: files['/video']!.length, url: `http://${HOST}/video` }),
      info({ itag: 140, mimeType: 'audio/mp4', codecs: 'mp4a.40.2', contentLength: files['/audio']!.length, url: `http://${HOST}/audio` }),
    ];
    __setYouTubeRouteDepsForTests({
      readerFactory: (() => ({ route: routeName, streams: async () => ({ live: false, duration: 4, streams, prerollMs: 0 }) })) as any,
      rangeOptions: { allowUrl: (url) => url.hostname === HOST },
    });
  });

  test('a held session says how long until its bytes start', async () => {
    __setYouTubeRouteDepsForTests({ readerFactory: (() => ({ route: routeName, streams: async () => ({ live: false, duration: 4, prerollMs: 20_000, streams: [info({ url: `http://${HOST}/video`, contentLength: 12 })] }) })) as any, rangeOptions: { allowUrl: (url) => url.hostname === HOST } });
    const reply = await (await post({ 'x-maipai-home-token': homeViewToken() })).json() as { starts_in_ms: number };
    expect(reply.starts_in_ms).toBeGreaterThan(19_000);
    expect(reply.starts_in_ms).toBeLessThanOrEqual(20_000);
  });

  test('a session needs the Home token', async () => {
    const request = new Request('http://127.0.0.1:8770/stack/v1/youtube/sessions', { method: 'POST', headers: { host: '127.0.0.1:8770', 'content-type': 'application/json' }, body: '{}' });
    const reply = await guardedFetch((r) => app.fetch(r))(request, null);
    expect(reply.status).toBe(401);
  });

  test('a session serves ranges and HLS and never shows an upstream address', async () => {
    const created = await post({ 'x-maipai-home-token': homeViewToken() });
    const text = await created.text();
    expect(created.status).toBe(201);
    expect(text).not.toContain('fixture.invalid');
    const { session, tracks } = JSON.parse(text) as { session: string; tracks: Array<{ id: string }> };
    const base = `/stack/v1/youtube/sessions/${session}`;
    const track = `${base}/tracks/${tracks[0]!.id}`;

    const full = await app.request(track);
    expect(full.status).toBe(200);
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(Uint8Array.from(files['/video']!) as never);

    const part = await app.request(track, { headers: { range: 'bytes=4-11' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 4-11/${files['/video']!.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(files['/video']!.slice(4, 12));

    expect((await app.request(track, { headers: { range: 'bytes=999999-' } })).status).toBe(416);

    const master = await app.request(`${base}/hls.m3u8`);
    expect(master.status).toBe(200);
    const masterText = await master.text();
    expect(masterText).toContain(`hls/${tracks[0]!.id}.m3u8`);
    expect(masterText).not.toContain('fixture.invalid');

    const media = await app.request(`${base}/hls/${tracks[0]!.id}.m3u8`);
    expect(media.status).toBe(200);
    expect(await media.text()).toContain(`../tracks/${tracks[0]!.id}`);
  });

  const open = async () => {
    const { session, tracks } = (await (await post({ 'x-maipai-home-token': homeViewToken() })).json()) as { session: string; tracks: Array<{ id: string }> };
    return `/stack/v1/youtube/sessions/${session}/tracks/${tracks[0]!.id}`;
  };

  test('the lookup exit carries the stream after a rule sends youtube elsewhere', async () => {
    const track = await open();
    createRoute({ name: `${routeName}-other`, url: 'http://127.0.0.1:1' });
    putRule({ match: { kind: 'purpose', purpose: 'youtube' }, route: `${routeName}-other`, strict: false });
    const full = await app.request(track);
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(Uint8Array.from(files['/video']!) as never);
    expect(seen.length).toBeGreaterThan(0);
  });

  test('a stream on a resting exit stops and is not sent another way', async () => {
    const track = await open();
    createRoute({ name: `${routeName}-other`, url: `http://127.0.0.1:${proxy.port}` });
    serviceWall().reportBlock('youtube', getRoute(routeName).id, 'http_429');
    const before = seen.length;
    const reply = await app.request(track);
    await expect(reply.arrayBuffer().then((b) => { if (reply.ok && b.byteLength === files['/video']!.length) return 'whole'; throw new Error('stopped'); })).rejects.toThrow();
    expect(seen.length).toBe(before);
  });
});
