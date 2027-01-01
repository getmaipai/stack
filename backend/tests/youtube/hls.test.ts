import { describe, expect, test } from 'bun:test';
import { hlsIframePlaylist, hlsMasterPlaylist, hlsMediaPlaylist, hlsSubtitlePlaylist, indexTrack, parseTrackHead, type HlsTrack } from '../../src/youtube/hls.js';
import { YouTubeReadError } from '../../src/youtube/errors.js';

// Fragmented MP4 built by hand: ftyp | moov | sidx | gap | segments.
const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const u8 = (...v: number[]) => new Uint8Array(v);
const zero = (n: number) => new Uint8Array(n);
const u16 = (v: number) => u8(v >> 8, v & 255);
const u32 = (v: number) => u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const u64 = (v: number) => join(u32(Math.floor(v / 2 ** 32)), u32(v >>> 0));
const box = (type: string, ...body: Uint8Array[]) => {
  const payload = join(zero(0), ...body);
  return join(u32(payload.length + 8), new TextEncoder().encode(type), payload);
};

const avc1 = (width: number, height: number) => box('avc1', zero(24), u16(width), u16(height), zero(50), box('avcC', u8(1, 0x64, 0x00, 0x28, 0xff)));
const esds = box('esds', zero(4), u8(0x03, 25, 0, 1, 0), u8(0x04, 17, 0x40), zero(12), u8(0x05, 2, 0x12, 0x10));
const mp4a = box('mp4a', zero(16), u16(2), zero(10), esds);

interface Fixture { file: Uint8Array; media: Uint8Array[]; headLength: number; initSize: number }
function fixture(entry: Uint8Array, opts: { version?: 0 | 1; firstOffset?: number; sizes?: number[]; durations?: number[]; nested?: boolean; moovPad?: number } = {}): Fixture {
  const { version = 0, firstOffset = 0, sizes = [40, 55, 30], durations = [4000, 5005, 2500], nested = false, moovPad = 0 } = opts;
  const ftyp = box('ftyp', zero(8));
  const moov = box('moov', box('trak', box('mdia', box('minf', box('stbl', box('stsd', zero(4), u32(1), entry))))), box('free', zero(moovPad)));
  const time = version === 0 ? join(u32(0), u32(firstOffset)) : join(u64(0), u64(firstOffset));
  const refs = sizes.map((size, i) => join(u32(nested ? size + 2 ** 31 : size), u32(durations[i]!), u32(0x90000000)));
  const sidx = box('sidx', u8(version, 0, 0, 0), u32(1), u32(1000), time, u16(0), u16(sizes.length), ...refs);
  const media = sizes.map((size, i) => new Uint8Array(size).fill(i + 1));
  return { file: join(ftyp, moov, sidx, zero(firstOffset), ...media), media, headLength: ftyp.length + moov.length + sidx.length, initSize: ftyp.length + moov.length };
}

function track(bytes: Uint8Array, kind: 'video' | 'audio'): HlsTrack {
  const parsed = parseTrackHead(bytes, kind);
  if (!parsed || 'need' in parsed) throw new Error('fixture did not parse');
  return parsed;
}

function ranges(playlist: string) {
  return [...playlist.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)].map((m) => ({ size: Number(m[1]), offset: Number(m[2]) }));
}

function rangeServer(file: Uint8Array, status = 206) {
  const requests: { url: string; range: string | null }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get('range');
    requests.push({ url, range });
    const end = Number(/bytes=0-(\d+)/.exec(range || '')?.[1] ?? file.length - 1);
    return new Response(Buffer.from(file.slice(0, end + 1)), { status });
  };
  return { fetch, requests };
}

describe('youtube hls index', () => {
  for (const version of [0, 1] as const) {
    test(`sidx version ${version}: playlist byte ranges select exactly the segments`, () => {
      const f = fixture(avc1(1920, 1080), { version, firstOffset: 16 });
      const t = track(f.file.slice(0, f.headLength), 'video');
      expect(t).toMatchObject({ initSize: f.initSize, codec: 'avc1.640028', width: 1920, height: 1080, fps: null, peakBitrate: null });
      expect(t.bytes).toBe(125);
      expect(t.duration).toBeCloseTo(11.505, 3);
      for (const playlist of [hlsMediaPlaylist(t, 'video.mp4'), hlsIframePlaylist(t, 'video.mp4')]) {
        expect(playlist).toContain(`#EXT-X-MAP:URI="video.mp4",BYTERANGE="${f.initSize}@0"`);
        expect(playlist).toContain('#EXT-X-TARGETDURATION:6');
        expect(playlist).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
        expect(playlist.trimEnd().endsWith('#EXT-X-ENDLIST')).toBe(true);
        expect<unknown>(ranges(playlist).map((r) => f.file.slice(r.offset, r.offset + r.size))).toEqual(f.media);
      }
      expect(hlsIframePlaylist(t, 'video.mp4')).toContain('#EXT-X-I-FRAMES-ONLY');
      expect(hlsMediaPlaylist(t, 'video.mp4')).toContain('#EXTINF:5.005,');
    });
  }

  test('audio head gives the AAC codec and channel count', () => {
    expect(track(fixture(mp4a).file, 'audio')).toMatchObject({ codec: 'mp4a.40.2', channels: 2 });
  });

  test('a head that stops inside the index asks for the exact length', () => {
    const f = fixture(avc1(1280, 720));
    expect(parseTrackHead(f.file.slice(0, f.headLength - 5), 'video')).toEqual({ need: f.headLength });
  });

  test('anything that cannot be served without a transcode, or is broken, is refused', () => {
    const vp9 = box('vp09', zero(78));
    expect(parseTrackHead(fixture(vp9).file, 'video')).toBeNull();
    expect(parseTrackHead(fixture(box('Opus', zero(28))).file, 'audio')).toBeNull();
    expect(parseTrackHead(fixture(avc1(2560, 1440)).file, 'video')).toBeNull();
    expect(parseTrackHead(fixture(avc1(1920, 1080), { nested: true }).file, 'video')).toBeNull();
    expect(parseTrackHead(zero(200), 'video')).toBeNull();
    expect(parseTrackHead(fixture(box('avc1', zero(4))).file, 'video')).toBeNull();
    expect(parseTrackHead(fixture(box('avc1', zero(24), u16(640), u16(360), zero(50))).file, 'video')).toBeNull();
    // A reference count far larger than the box must not read past it.
    const f = fixture(avc1(1280, 720));
    const lying = f.file.slice();
    const countAt = f.headLength - 3 * 12 - 2;
    lying.set(u16(60000), countAt);
    expect(parseTrackHead(lying, 'video')).toBeNull();
  });

  test('a portrait 1080p video is still within 1080p', () => {
    expect(track(fixture(avc1(1080, 1920)).file, 'video')).toMatchObject({ width: 1080, height: 1920 });
  });
});

describe('youtube hls fetch', () => {
  test('refuses when no fetch is given', async () => {
    const error = await indexTrack('https://media.example.com/v', 'video', {}).catch((e) => e);
    expect(error).toBeInstanceOf(YouTubeReadError);
    expect(error.kind).toBe('refused');
  });

  test('reads a bounded head with one request and keeps the declared rates', async () => {
    const f = fixture(avc1(1920, 1080));
    const server = rangeServer(f.file);
    const t = await indexTrack('https://media.example.com/v', 'video', { fetch: server.fetch, fps: 60, bitrate: 5_000_000 });
    expect(t).toMatchObject({ fps: 60, peakBitrate: 5_000_000, initSize: f.initSize });
    expect(server.requests).toEqual([{ url: 'https://media.example.com/v', range: 'bytes=0-65535' }]);
  });

  test('a long index is fetched a second time at the exact size', async () => {
    const sizes = Array.from({ length: 6000 }, () => 10);
    const f = fixture(avc1(1280, 720), { sizes, durations: sizes.map(() => 1000) });
    const server = rangeServer(f.file);
    const t = await indexTrack('https://media.example.com/v', 'video', { fetch: server.fetch });
    expect(t?.segments).toHaveLength(6000);
    expect(server.requests.map((r) => r.range)).toEqual(['bytes=0-65535', `bytes=0-${f.headLength - 1}`]);
  });

  test('a head over the 4 MB cap is never requested', async () => {
    const f = fixture(avc1(1280, 720), { moovPad: 70_000 });
    const huge = f.file.slice(0, 65536);
    huge.set(u32(5 * 1024 * 1024), 16);
    const server = rangeServer(huge);
    expect(await indexTrack('https://media.example.com/v', 'video', { fetch: server.fetch })).toBeNull();
    expect(server.requests).toHaveLength(1);
  });

  test('a refused or ignored range is a typed error, not a whole download', async () => {
    const f = fixture(avc1(1280, 720));
    for (const [status, kind] of [[403, 'bot_check'], [410, 'gone'], [200, 'transient']] as const) {
      const error = await indexTrack('https://media.example.com/v', 'video', { fetch: rangeServer(f.file, status).fetch }).catch((e) => e);
      expect(error).toBeInstanceOf(YouTubeReadError);
      expect(error.kind).toBe(kind);
    }
  });
});

describe('youtube hls master playlist', () => {
  const video = (w: number, h: number) => track(fixture(avc1(w, h)).file, 'video');
  const audio = track(fixture(mp4a).file, 'audio');

  test('lists the variant ladder, one default audio, captions and the I-frame list', () => {
    const low = { ...video(1280, 720), fps: 30, peakBitrate: 900 };
    const high = { ...video(1920, 1080), fps: 29.97 };
    const master = hlsMasterPlaylist({
      videos: [{ track: low, uri: 'video.m3u8?v=720' }, { track: high, uri: 'video.m3u8' }],
      audio: [{ track: audio, uri: 'audio-es.m3u8', name: 'Spanish', language: 'es' }, { track: audio, uri: 'audio-en.m3u8', name: 'English', language: 'en', isDefault: true }],
      captions: [{ uri: 'subs-en.m3u8', name: 'English', language: 'en' }],
      iframe: { track: low, uri: 'iframe.m3u8' },
    });
    const media = master.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:'));
    expect(media).toHaveLength(3);
    expect(media.find((l) => l.includes('audio-es'))).toContain('DEFAULT=NO');
    expect(media.find((l) => l.includes('audio-en'))).toContain('DEFAULT=YES');
    expect(media.find((l) => l.includes('TYPE=SUBTITLES'))).toContain('LANGUAGE="en",DEFAULT=NO');
    const variants = master.split('\n').filter((l) => l.startsWith('#EXT-X-STREAM-INF:'));
    expect(variants[0]).toContain('CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=30,AUDIO="aac",SUBTITLES="subs"');
    expect(variants[1]).toContain('RESOLUTION=1920x1080,FRAME-RATE=29.970');
    for (const line of variants) {
      const bandwidth = Number(/[:,]BANDWIDTH=(\d+)/.exec(line)![1]);
      expect(bandwidth).toBeGreaterThanOrEqual(Number(/AVERAGE-BANDWIDTH=(\d+)/.exec(line)![1]));
    }
    expect(master).toContain('video.m3u8?v=720\n');
    // The only lines that are not tags are the variant URIs, each right after its STREAM-INF.
    expect(master.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['video.m3u8?v=720', 'video.m3u8']);
    expect(media.filter((l) => l.includes('TYPE=AUDIO')).every((l) => l.includes('AUTOSELECT=YES,CHANNELS="2"'))).toBe(true);
    const mean = (t: HlsTrack) => Math.round((t.bytes * 8) / t.duration);
    expect(variants[0]).toContain(`AVERAGE-BANDWIDTH=${mean(low) + mean(audio)},`);
    expect(master).toContain('#EXT-X-I-FRAME-STREAM-INF:');
    expect(master).toContain('URI="iframe.m3u8"');
  });

  test('with no captions there is no subtitle group, and the first audio is the default', () => {
    const master = hlsMasterPlaylist({ videos: [{ track: video(1280, 720), uri: 'v.m3u8' }], audio: [{ track: audio, uri: 'a.m3u8', name: 'Audio' }] });
    expect(master).not.toContain('SUBTITLES');
    expect(master).not.toContain('I-FRAME');
    expect(master).toContain('DEFAULT=YES');
  });

  test('names from the video cannot add a line or an attribute', () => {
    const master = hlsMasterPlaylist({ videos: [{ track: video(1280, 720), uri: 'v.m3u8' }], audio: [{ track: audio, uri: 'a.m3u8', name: 'x",URI="https://evil.example.com\n#EXT-X-KEY' }] });
    expect(master.split('\n').some((l) => l.startsWith('#EXT-X-KEY'))).toBe(false);
    expect(master).not.toContain('URI="https://evil');
  });

  test('an empty ladder or audio list is an error', () => {
    expect(() => hlsMasterPlaylist({ videos: [], audio: [{ track: audio, uri: 'a.m3u8', name: 'a' }] })).toThrow();
    expect(() => hlsMasterPlaylist({ videos: [{ track: video(1280, 720), uri: 'v.m3u8' }], audio: [] })).toThrow();
  });

  test('the caption playlist is one segment over the whole video', () => {
    const playlist = hlsSubtitlePlaylist(11.505, 'subs-en.vtt');
    expect(playlist).toContain('#EXT-X-TARGETDURATION:12');
    expect(playlist).toContain('#EXTINF:11.505,\nsubs-en.vtt\n#EXT-X-ENDLIST');
  });
});
