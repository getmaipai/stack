// A live stream through the relay: YouTube's playlists are read on demand and rewritten so that only this Stack's
// addresses leave it. One request per playlist read and per segment, through the egress door, never retried.
import { egressFetch } from '@/egress/door';
import { YouTubeReadError } from './errors';

export interface LiveOptions { egress?: string; send?: typeof egressFetch; allowUrl?: (url: URL) => boolean; timeoutMs?: number; signal?: AbortSignal }
export type LiveVariant = { url: string; height?: number; width?: number; fps?: number; bitrate?: number; codecs: string; segments: Map<number, string> };
export type LiveState = { variants: Map<string, LiveVariant>; /** The first failure. After it the session sends nothing: a player retries by itself, and no retry may reach YouTube. */ dead?: YouTubeReadError };

/** One live request for a session: the first failure ends the session's requests. A viewer closing the page is not a failure. */
export async function onceForSession<T>(state: LiveState, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (state.dead) throw state.dead;
  try { return await work(); } catch (error) {
    if (!signal?.aborted) state.dead = error instanceof YouTubeReadError ? error : refused();
    throw error;
  }
}

const KEPT = ['#EXTM3U', '#EXT-X-VERSION', '#EXT-X-TARGETDURATION', '#EXT-X-MEDIA-SEQUENCE', '#EXT-X-DISCONTINUITY', '#EXT-X-PROGRAM-DATE-TIME', '#EXTINF', '#EXT-X-ENDLIST', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-PLAYLIST-TYPE'];
const SEGMENTS_KEPT = 600;
const refused = () => new YouTubeReadError('transient', 'The video host refused the live stream. Start it again later.');
const allowed = (url: URL) => url.protocol === 'https:' && (url.hostname === 'googlevideo.com' || url.hostname.endsWith('.googlevideo.com'));

export async function liveFetch(address: string, options: LiveOptions): Promise<Response> {
  let url = new URL(address);
  for (let hop = 0; hop <= 3; hop++) {
    if (!(options.allowUrl ?? allowed)(url)) throw new YouTubeReadError('transient', 'The live stream address is not allowed. Start the video again.');
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20000);
    const response = await (options.send ?? egressFetch)('youtube', url.href, { egress: options.egress, background: false, manualRedirect: true, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) break;
      url = new URL(location, url); continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw refused(); }
    return response;
  }
  throw refused();
}

const attribute = (line: string, name: string) => new RegExp(`(?:[:,])${name}=("[^"]*"|[^,]*)`).exec(line)?.[1]?.replace(/^"|"$/g, '');

/** The live master playlist: one variant per quality, each a muxed stream. */
export async function openLive(manifestUrl: string, options: LiveOptions): Promise<LiveState> {
  const lines = (await (await liveFetch(manifestUrl, options)).text()).split(/\r?\n/);
  const found: LiveVariant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = lines[i + 1]?.trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:') || !next || next.startsWith('#')) continue;
    const size = /^(\d+)x(\d+)$/.exec(attribute(line, 'RESOLUTION') ?? '');
    const fps = Number(attribute(line, 'FRAME-RATE')), bitrate = Number(attribute(line, 'BANDWIDTH'));
    found.push({ url: new URL(next, manifestUrl).href, codecs: attribute(line, 'CODECS') ?? '', ...(size ? { width: Number(size[1]), height: Number(size[2]) } : {}), ...(fps > 0 ? { fps } : {}), ...(bitrate > 0 ? { bitrate } : {}), segments: new Map() });
  }
  // A quality with no stated size could not be held to the household ceiling. Every device plays H.264; other codecs are kept only when there is no H.264 at all.
  const sized = found.filter((v) => v.height);
  const avc = sized.filter((v) => v.codecs.includes('avc1'));
  const variants = avc.length ? avc : sized;
  if (!variants.length) throw new YouTubeReadError('transient', 'This live stream has no playlist the Stack can relay.');
  return { variants: new Map(variants.map((variant, i) => [`live-${i}`, variant])) };
}

export async function liveMediaPlaylist(id: string, variant: LiveVariant, options: LiveOptions): Promise<string> {
  const lines = (await (await liveFetch(variant.url, options)).text()).split(/\r?\n/);
  let sequence = Number(lines.find((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))?.split(':')[1] ?? 0);
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY') && !line.includes('METHOD=NONE')) throw new YouTubeReadError('refused', 'This live stream is encrypted. The Stack cannot relay it.');
    if (line.startsWith('#')) { if (!line.includes('URI=') && KEPT.some((tag) => line.startsWith(tag))) out.push(line); continue; }
    variant.segments.set(sequence, new URL(line, variant.url).href);
    out.push(`../tracks/${id}_s${sequence}`);
    sequence++;
  }
  while (variant.segments.size > SEGMENTS_KEPT) variant.segments.delete(variant.segments.keys().next().value!);
  return `${out.join('\n')}\n`;
}

export function liveMaster(state: LiveState): string {
  const lines = ['#EXTM3U', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const [id, v] of state.variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${v.bitrate ?? 1_000_000}${v.width ? `,RESOLUTION=${v.width}x${v.height}` : ''}${v.codecs ? `,CODECS="${v.codecs}"` : ''}${v.fps ? `,FRAME-RATE=${v.fps}` : ''}`, `hls/${id}.m3u8`);
  }
  return `${lines.join('\n')}\n`;
}
