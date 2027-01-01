import { egressFetch } from '@/egress/door';
import { YouTubeReadError } from './errors.js';
import type { YouTubeStreamInfo } from './streams.js';
import type { HlsTrack } from './hls.js';

export interface TrackSource { readonly length: number; open(start: number, end: number, signal?: AbortSignal): ReadableStream<Uint8Array> }
export type Track = { info: YouTubeStreamInfo; source: TrackSource; hls?: HlsTrack };
export type RelayFetch = typeof egressFetch;
export interface RangeOptions {
  egress?: string; send?: RelayFetch; maxRangeBytes?: number; connectTimeoutMs?: number; idleTimeoutMs?: number;
  allowUrl?: (url: URL) => boolean; notBefore?: number; refresh?: () => Promise<YouTubeStreamInfo>;
}
const error = (message: string) => new YouTubeReadError('transient', message);
const sleepUntil = async (time: number, signal?: AbortSignal) => {
  while (Date.now() < time) await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, Math.min(1000, time - Date.now()));
    const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
};
function expired(url: string) { const value = Number(new URL(url).searchParams.get('expire')); return Number.isFinite(value) && value * 1000 < Date.now(); }
function allowed(url: URL, allow?: (url: URL) => boolean) { return url.protocol === 'https:' && (allow?.(url) ?? (url.hostname === 'googlevideo.com' || url.hostname.endsWith('.googlevideo.com'))); }

export function rangeSource(info: YouTubeStreamInfo, options: RangeOptions = {}): TrackSource {
  const length = info.contentLength, max = options.maxRangeBytes ?? 8 * 1024 * 1024;
  return { length, open(start, end, signal) {
    const localAbort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;
    let cursor = start, address = info.url, noBytes = 0, refreshed = false;
    return new ReadableStream<Uint8Array>({ async pull(controller) {
      try {
        if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
        await sleepUntil(options.notBefore ?? 0, combined);
        if (cursor > end) { controller.close(); return; }
        const targetEnd = Math.min(end, cursor + max - 1);
        let hops = 0;
        while (true) {
          const parsed = new URL(address);
          if (!allowed(parsed, options.allowUrl)) throw error('The stream address is not allowed. Resolve the video again.');
          const abort = new AbortController(); const relayAbort = () => abort.abort(); combined.addEventListener('abort', relayAbort, { once: true });
          const timeout = setTimeout(() => abort.abort(), options.connectTimeoutMs ?? 20000);
          let response: Response;
          try { response = await (options.send ?? egressFetch)('youtube', address, { egress: options.egress, background: false, manualRedirect: true, signal: abort.signal, headers: { Range: `bytes=${cursor}-${targetEnd}` } }); }
          finally { clearTimeout(timeout); combined.removeEventListener('abort', relayAbort); }
          if (response.status >= 300 && response.status < 400) {
            if (hops++ >= 3) throw error('The stream redirected too many times. Resolve the video again.');
            const location = response.headers.get('location'); if (!location) throw error('The stream redirect had no address.');
            const next = new URL(location, address); if (!allowed(next, options.allowUrl)) throw error('The stream redirected outside the allowed video host.');
            address = next.href; await response.body?.cancel(); continue;
          }
          if (response.status === 403 && expired(address) && !refreshed && options.refresh) {
            refreshed = true; const fresh = await options.refresh();
            if (fresh.itag !== info.itag || fresh.audioTrack?.id !== info.audioTrack?.id || fresh.contentLength !== length) throw error('The refreshed stream no longer matches this track. Start a new session.');
            address = fresh.url; await response.body?.cancel(); continue;
          }
          if (response.status === 429 || response.status === 403) throw error('The video host refused this stream. Start a new session later.');
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
          if (response.status !== 206 || !match || Number(match[1]) !== cursor) throw error('The video host returned an invalid byte range. Start a new session.');
          const reader = response.body?.getReader(); if (!reader) throw error('The video host returned an empty stream.');
          let got = 0;
          while (cursor <= targetEnd) {
            let idle: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([reader.read(), new Promise<never>((_, reject) => { idle = setTimeout(() => reject(error('The video stream stalled.')), options.idleTimeoutMs ?? 20000); })]);
            if (idle) clearTimeout(idle);
            if (next.done) break;
            const chunk = next.value; got += chunk.byteLength; cursor += chunk.byteLength; controller.enqueue(chunk);
          }
          if (cursor > end) { await reader.cancel().catch(() => undefined); controller.close(); return; }
          if (got === 0) { if (++noBytes >= 2) throw error('The video host returned no bytes twice. Start a new session.'); }
          else noBytes = 0;
          await reader.cancel().catch(() => undefined); break;
        }
      } catch (e) { controller.error(e); }
    }, cancel() { localAbort.abort(); } });
  } };
}

export interface RelaySession { id: string; expiresAt: number; duration?: number; live?: boolean; tracks: Map<string, Track>; notBefore: number }
const sessions = new Map<string, RelaySession>();
export function addSession(session: Omit<RelaySession, 'id'> & { id?: string }) {
  while (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
  const id = session.id ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const value = { ...session, id } as RelaySession; sessions.set(id, value); return value;
}
export function getSession(id: string) { const value = sessions.get(id); if (!value || value.expiresAt <= Date.now()) { sessions.delete(id); return undefined; } return value; }
export function resetRelayForTests() { sessions.clear(); }
