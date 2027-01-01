import { classifyStatus, YouTubeReadError } from './errors.js';

export type HlsFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface HlsSegment { offset: number; size: number; duration: number }

export interface HlsTrack {
  initSize: number;
  segments: HlsSegment[];
  duration: number;
  bytes: number;
  codec: string;
  width: number;
  height: number;
  channels: number;
  fps: number | null;
  peakBitrate: number | null;
}

const HEAD_BYTES = 65536;
const MAX_HEAD = 4 * 1024 * 1024;

// --- byte readers ---------------------------------------------------------
// Every read is guarded so untrusted bytes never throw past a buffer or box.

class Reader {
  constructor(readonly buf: Uint8Array, readonly start: number, readonly end: number) {}

  u8(pos: number): number | null {
    if (pos < 0 || pos + 1 > this.end || pos < this.start) return null;
    return this.buf[pos]!;
  }
  u16(pos: number): number | null {
    if (pos < 0 || pos + 2 > this.end || pos < this.start) return null;
    return (this.buf[pos]! << 8) | this.buf[pos + 1]!;
  }
  u32(pos: number): number | null {
    if (pos < 0 || pos + 4 > this.end || pos < this.start) return null;
    const b = this.buf;
    return ((b[pos]! << 24) | (b[pos + 1]! << 16) | (b[pos + 2]! << 8) | b[pos + 3]!) >>> 0;
  }
  // 64-bit values stay within Number range for realistic file sizes.
  u64(pos: number): number | null {
    const hi = this.u32(pos);
    const lo = this.u32(pos + 4);
    if (hi === null || lo === null) return null;
    return hi * 4294967296 + lo;
  }
  fourcc(pos: number): string | null {
    if (pos < 0 || pos + 4 > this.end || pos < this.start) return null;
    const b = this.buf;
    return String.fromCharCode(b[pos]!, b[pos + 1]!, b[pos + 2]!, b[pos + 3]!);
  }
}

interface BoxHeader { type: string; body: number; end: number }

// Reads one box header at pos. The declared end may run past the buffer so a
// truncated sidx or moov can still be detected; reads inside stay guarded.
function readBox(r: Reader, pos: number): BoxHeader | null {
  const size = r.u32(pos);
  if (size === null) return null;
  if (size < 8) return null;
  const type = r.fourcc(pos + 4);
  if (type === null) return null;
  let body = pos + 8;
  let end = pos + size;
  if (size === 1) {
    const largesize = r.u64(pos + 8);
    if (largesize === null) return null;
    body = pos + 16;
    end = pos + largesize;
  }
  if (end <= pos) return null;
  return { type, body, end };
}

// Walks contiguous child boxes from body to limit, calling visit for each.
function walkChildren(r: Reader, body: number, limit: number, visit: (box: BoxHeader) => boolean | void): boolean {
  let pos = body;
  while (pos < limit) {
    const box = readBox(r, pos);
    if (!box) return false;
    if (visit(box) === false) return false;
    pos = box.end;
  }
  return true;
}

// Finds the first child box of the given type within [body, limit).
function findChild(r: Reader, body: number, limit: number, type: string): BoxHeader | null {
  let found: BoxHeader | null = null;
  walkChildren(r, body, limit, (box) => {
    if (box.type === type && !found) found = box;
  });
  return found;
}

// --- sample entries -------------------------------------------------------

// esds descriptors: a tag, a length of 1 to 4 bytes, then the payload.
function aacCodec(r: Reader, esdsBody: number): string | null {
  const payload = (pos: number, tag: number): number | null => {
    if (r.u8(pos) !== tag) return null;
    for (let q = pos + 1; q < pos + 5; q++) {
      const byte = r.u8(q);
      if (byte === null) return null;
      if ((byte & 0x80) === 0) return q + 1;
    }
    return null;
  };
  const es = payload(esdsBody + 4, 0x03);
  const config = es === null ? null : payload(es + 3, 0x04);
  const specific = config === null ? null : payload(config + 13, 0x05);
  if (config === null || specific === null) return null;
  const objectType = r.u8(config);
  const first = r.u8(specific);
  if (objectType === null || first === null) return null;
  return `mp4a.${objectType.toString(16)}.${first >> 3}`;
}

function parseVideoEntry(r: Reader, entryStart: number, entryEnd: number): { codec: string; width: number; height: number } | null {
  if (r.fourcc(entryStart + 4) !== 'avc1') return null;
  const width = r.u16(entryStart + 32);
  const height = r.u16(entryStart + 34);
  if (width === null || height === null || width === 0 || height === 0) return null;
  // Refuse anything whose shorter side exceeds 1080.
  if (Math.min(width, height) > 1080) return null;

  // PPCCLL is avcC bytes 1 to 3; without them the codec would be a guess.
  const avcC = findChild(r, entryStart + 86, entryEnd, 'avcC');
  if (!avcC) return null;
  const parts = [1, 2, 3].map((i) => r.u8(avcC.body + i));
  if (parts.some((p) => p === null)) return null;
  return { codec: `avc1.${parts.map((p) => p!.toString(16).padStart(2, '0')).join('')}`, width, height };
}

function parseAudioEntry(r: Reader, entryStart: number, entryEnd: number): { codec: string; channels: number } | null {
  if (r.fourcc(entryStart + 4) !== 'mp4a') return null;
  const channels = r.u16(entryStart + 24);
  if (channels === null || channels === 0) return null;

  const esds = findChild(r, entryStart + 36, entryEnd, 'esds');
  const codec = esds ? aacCodec(r, esds.body) : null;
  return codec ? { codec, channels } : null;
}

// --- sidx -----------------------------------------------------------------

interface SidxResult { segments: HlsSegment[]; timescale: number }

function parseSidx(r: Reader, sidx: BoxHeader): SidxResult | null {
  const version = r.u8(sidx.body);
  if (version === null) return null;
  // After the FullBox header (4 bytes): reference id (u32), timescale (u32).
  const timescale = r.u32(sidx.body + 8);
  if (timescale === null || timescale === 0) return null;

  let earliest: number | null;
  let firstOffset: number | null;
  if (version === 1) {
    earliest = r.u64(sidx.body + 12);
    firstOffset = r.u64(sidx.body + 20);
  } else {
    earliest = r.u32(sidx.body + 12);
    firstOffset = r.u32(sidx.body + 16);
  }
  if (earliest === null || firstOffset === null) return null;

  const countPos = version === 1 ? sidx.body + 28 : sidx.body + 20;
  const reserved = r.u16(countPos);
  const count = r.u16(countPos + 2);
  if (reserved === null || count === null || count === 0) return null;

  const refsPos = countPos + 4;
  // Each reference is 12 bytes; the count must fit inside the box.
  if (refsPos + count * 12 > sidx.end) return null;

  const segments: HlsSegment[] = [];
  let offset = sidx.end + firstOffset;
  for (let i = 0; i < count; i++) {
    const base = refsPos + i * 12;
    const rawSize = r.u32(base);
    const duration = r.u32(base + 4);
    const refType = r.u32(base + 8);
    if (rawSize === null || duration === null || refType === null) return null;
    // Top bit of referenced_size marks a nested index; we only serve flat lists.
    if ((rawSize & 0x80000000) !== 0) return null;
    const size = rawSize;
    segments.push({ offset, size, duration: duration / timescale });
    offset += size;
  }
  return { segments, timescale };
}

// --- track head -----------------------------------------------------------

export function parseTrackHead(bytes: Uint8Array, kind: 'video' | 'audio'): HlsTrack | { need: number } | null {
  const r = new Reader(bytes, 0, bytes.length);

  // Locate the top level moov and sidx boxes. A box whose declared end runs
  // past the buffer is still recorded so we can ask for exactly more bytes.
  let moov: BoxHeader | null = null;
  let sidx: BoxHeader | null = null;
  let pos = 0;
  while (pos < r.end) {
    const box = readBox(r, pos);
    if (!box) break;
    if (box.type === 'moov' && !moov) moov = box;
    if (box.type === 'sidx' && !sidx) sidx = box;
    if (box.end <= pos) break;
    pos = box.end;
  }
  if (!moov || !sidx) return null;

  // When moov runs past the buffer we need more bytes plus slack for children.
  if (moov.end > r.end) return { need: moov.end + 65536 };
  // When the sidx header is present but the box is longer than the buffer.
  if (sidx.end > r.end) return { need: sidx.end };

  // Sample entry is the first child of moov/trak/mdia/minf/stbl/stsd.
  const trak = findChild(r, moov.body, moov.end, 'trak');
  if (!trak) return null;
  const mdia = findChild(r, trak.body, trak.end, 'mdia');
  if (!mdia) return null;
  const minf = findChild(r, mdia.body, mdia.end, 'minf');
  if (!minf) return null;
  const stbl = findChild(r, minf.body, minf.end, 'stbl');
  if (!stbl) return null;
  const stsd = findChild(r, stbl.body, stbl.end, 'stsd');
  if (!stsd) return null;
  // stsd body: version+flags(4) + entry count(4), then the first entry.
  const entryStart = stsd.body + 8;
  const entry = readBox(r, entryStart);
  if (!entry || entry.end > stsd.end) return null;

  let codec: string;
  let width = 0;
  let height = 0;
  let channels = 0;
  if (kind === 'video') {
    const v = parseVideoEntry(r, entryStart, entry.end);
    if (!v) return null;
    codec = v.codec; width = v.width; height = v.height;
  } else {
    const a = parseAudioEntry(r, entryStart, entry.end);
    if (!a) return null;
    codec = a.codec; channels = a.channels;
  }

  const sidxResult = parseSidx(r, sidx);
  if (!sidxResult) return null;

  const initSize = moov.end;
  const totalDuration = sidxResult.segments.reduce((sum, s) => sum + s.duration, 0);
  const bytesTotal = sidxResult.segments.reduce((sum, s) => sum + s.size, 0);

  return {
    initSize,
    segments: sidxResult.segments,
    duration: totalDuration,
    bytes: bytesTotal,
    codec,
    width,
    height,
    channels,
    fps: null,
    peakBitrate: null,
  };
}

// --- fetch ----------------------------------------------------------------

export async function indexTrack(
  url: string,
  kind: 'video' | 'audio',
  options: { fetch?: HlsFetch; fps?: number; bitrate?: number; signal?: AbortSignal } = {},
): Promise<HlsTrack | null> {
  if (!options.fetch) throw new YouTubeReadError('refused', 'HLS indexing requires an injected fetch');
  const doFetch = options.fetch;

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(20_000)])
    : AbortSignal.timeout(20_000);

  const headResponse = await doFetch(url, {
    headers: { Range: `bytes=0-${HEAD_BYTES - 1}` },
    redirect: 'manual',
    signal,
  });
  if (headResponse.status !== 206) {
    throw new YouTubeReadError(classifyStatus(headResponse.status) ?? 'transient', `Range request returned status ${headResponse.status}`);
  }
  const headBytes = new Uint8Array(await headResponse.arrayBuffer());

  let parsed = parseTrackHead(headBytes, kind);
  if (parsed && 'need' in parsed) {
    const need = parsed.need;
    if (need > MAX_HEAD) return null;
    const fullResponse = await doFetch(url, {
      headers: { Range: `bytes=0-${need - 1}` },
      redirect: 'manual',
      signal,
    });
    if (fullResponse.status !== 206) {
      throw new YouTubeReadError(classifyStatus(fullResponse.status) ?? 'transient', `Range request returned status ${fullResponse.status}`);
    }
    const fullBytes = new Uint8Array(await fullResponse.arrayBuffer());
    parsed = parseTrackHead(fullBytes, kind);
    if (!parsed || 'need' in parsed) return null;
  }
  if (!parsed || 'need' in parsed) return null;

  const track = parsed as HlsTrack;
  if (options.fps !== undefined) track.fps = options.fps;
  if (options.bitrate !== undefined) track.peakBitrate = options.bitrate;
  return track;
}

// --- playlists ------------------------------------------------------------

const clean = (value: string): string => value.replace(/"/g, '').replace(/\r/g, '').replace(/\n/g, '');

const averageBits = (t: HlsTrack): number => Math.round((t.bytes * 8) / Math.max(1, t.duration));
// Never below the average, which BANDWIDTH must not be.
const peakBits = (t: HlsTrack): number => Math.max(t.peakBitrate ?? 0, averageBits(t));

function formatFrameRate(fps: number): string {
  return Number.isInteger(fps) ? String(fps) : fps.toFixed(3);
}

export function hlsMasterPlaylist(input: {
  videos: { track: HlsTrack; uri: string }[];
  audio: { track: HlsTrack; uri: string; name: string; language?: string; isDefault?: boolean }[];
  captions?: { uri: string; name: string; language: string }[];
  iframe?: { track: HlsTrack; uri: string };
}): string {
  const { videos, audio, captions, iframe } = input;
  if (videos.length === 0) throw new Error('hlsMasterPlaylist needs at least one video variant');
  if (audio.length === 0) throw new Error('hlsMasterPlaylist needs at least one audio rendition');

  const defaultIndex = Math.max(0, audio.findIndex((a) => a.isDefault));
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];

  audio.forEach((a, i) => {
    const attrs = [
      'TYPE=AUDIO',
      `GROUP-ID="aac"`,
      `NAME="${clean(a.name)}"`,
      a.language ? `LANGUAGE="${clean(a.language)}"` : '',
      `DEFAULT=${i === defaultIndex ? 'YES' : 'NO'}`,
      'AUTOSELECT=YES',
      `CHANNELS="${a.track.channels}"`,
      `URI="${clean(a.uri)}"`,
    ].filter(Boolean);
    lines.push(`#EXT-X-MEDIA:${attrs.join(',')}`);
  });

  if (captions && captions.length > 0) {
    captions.forEach((c) => {
      const attrs = [
        'TYPE=SUBTITLES',
        `GROUP-ID="subs"`,
        `NAME="${clean(c.name)}"`,
        `LANGUAGE="${clean(c.language)}"`,
        'DEFAULT=NO',
        'AUTOSELECT=YES',
        `URI="${clean(c.uri)}"`,
      ];
      lines.push(`#EXT-X-MEDIA:${attrs.join(',')}`);
    });
  }

  const defaultAudio = audio[defaultIndex]!;
  videos.forEach((v) => {
    const average = averageBits(v.track) + averageBits(defaultAudio.track);
    const bandwidth = peakBits(v.track) + peakBits(defaultAudio.track);
    const attrs = [
      `BANDWIDTH=${bandwidth}`,
      `AVERAGE-BANDWIDTH=${average}`,
      `CODECS="${clean(v.track.codec)},${clean(defaultAudio.track.codec)}"`,
      `RESOLUTION=${v.track.width}x${v.track.height}`,
      v.track.fps !== null ? `FRAME-RATE=${formatFrameRate(v.track.fps)}` : '',
      `AUDIO="aac"`,
      captions && captions.length > 0 ? `SUBTITLES="subs"` : '',
    ].filter(Boolean);
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`);
    lines.push(clean(v.uri));
  });

  if (iframe) {
    const attrs = [
      `BANDWIDTH=${peakBits(iframe.track)}`,
      `CODECS="${clean(iframe.track.codec)}"`,
      `RESOLUTION=${iframe.track.width}x${iframe.track.height}`,
      `URI="${clean(iframe.uri)}"`,
    ];
    lines.push(`#EXT-X-I-FRAME-STREAM-INF:${attrs.join(',')}`);
  }

  return lines.join('\n') + '\n';
}

function mediaHeader(track: HlsTrack, segmentUri: string, iframeOnly: boolean): string[] {
  const longest = track.segments.reduce((max, s) => Math.max(max, s.duration), 0);
  const target = Math.ceil(longest);
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:' + target,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  if (iframeOnly) lines.push('#EXT-X-I-FRAMES-ONLY');
  lines.push(`#EXT-X-MAP:URI="${clean(segmentUri)}",BYTERANGE="${track.initSize}@0"`);
  return lines;
}

export function hlsMediaPlaylist(track: HlsTrack, segmentUri: string): string {
  const lines = mediaHeader(track, segmentUri, false);
  track.segments.forEach((seg) => {
    lines.push(`#EXTINF:${seg.duration.toFixed(3)},`);
    lines.push(`#EXT-X-BYTERANGE:${seg.size}@${seg.offset}`);
    lines.push(clean(segmentUri));
  });
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

export function hlsIframePlaylist(track: HlsTrack, segmentUri: string): string {
  const lines = mediaHeader(track, segmentUri, true);
  track.segments.forEach((seg) => {
    lines.push(`#EXTINF:${seg.duration.toFixed(3)},`);
    lines.push(`#EXT-X-BYTERANGE:${seg.size}@${seg.offset}`);
    lines.push(clean(segmentUri));
  });
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

export function hlsSubtitlePlaylist(durationSeconds: number, vttUri: string): string {
  const target = Math.ceil(durationSeconds);
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:' + target,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXTINF:${durationSeconds.toFixed(3)},`,
    clean(vttUri),
    '#EXT-X-ENDLIST',
  ];
  return lines.join('\n') + '\n';
}