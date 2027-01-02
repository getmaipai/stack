import { egressFetch } from '@/egress/door';
import { YouTubeReadError } from './errors.js';
import type { YouTubeStreamInfo } from './streams.js';
import type { HlsTrack } from './hls.js';
import type { LiveState } from './liveRelay';
import { EgressError } from '@/egress/types';

export interface TrackSource { readonly length: number; open(start: number, end: number, signal?: AbortSignal): ReadableStream<Uint8Array> }
export type Track = { info: YouTubeStreamInfo; source: TrackSource; hls?: HlsTrack };
export type RelayFetch = typeof egressFetch;
export interface RangeOptions {
  egress?: string; send?: RelayFetch; maxRangeBytes?: number; connectTimeoutMs?: number; idleTimeoutMs?: number;
  allowUrl?: (url: URL) => boolean; notBefore?: number; refresh?: () => Promise<YouTubeStreamInfo>;
}
const error = (message: string) => new YouTubeReadError('transient', message);
export const sleepUntil = async (time: number, signal?: AbortSignal) => {
  while (Date.now() < time) await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, Math.min(1000, time - Date.now()));
    const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
};
function expired(url: string) { const value = Number(new URL(url).searchParams.get('expire')); return Number.isFinite(value) && value * 1000 < Date.now(); }
function allowed(url: URL, allow?: (url: URL) => boolean) {
  if (allow) return allow(url);
  return url.protocol === 'https:' && (url.hostname === 'googlevideo.com' || url.hostname.endsWith('.googlevideo.com'));
}

export function rangeSource(info: YouTubeStreamInfo, options: RangeOptions = {}): TrackSource {
  const length = info.contentLength, max = options.maxRangeBytes ?? 8 * 1024 * 1024;
  return { length, open(start, end, signal) {
    const requestedEnd = Math.min(end, length - 1);
    const localAbort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;
    let cursor = start;
    let address = info.url;
    let noBytes = 0;
    let hops = 0;
    let reader: any;
    let requestAbort: AbortController | undefined;
    let refreshedAddress: string | undefined;
    const clearRequest = async () => {
      if (reader) await reader.cancel().catch(() => undefined);
      reader = undefined;
      requestAbort?.abort();
      requestAbort = undefined;
    };
    const abortCurrent = () => { requestAbort?.abort(); void reader?.cancel().catch(() => undefined); };
    combined.addEventListener('abort', abortCurrent);
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
          await sleepUntil(options.notBefore ?? 0, combined);
          if (cursor > requestedEnd) { controller.close(); return; }
          for (;;) {
            if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
            if (!reader) {
              const targetEnd = Math.min(requestedEnd, cursor + max - 1);
              const parsed = new URL(address);
              if (!allowed(parsed, options.allowUrl)) throw error('The stream address is not allowed. Resolve the video again.');
              requestAbort = new AbortController();
              const relayAbort = () => requestAbort?.abort();
              combined.addEventListener('abort', relayAbort, { once: true });
              const timeout = setTimeout(() => { requestAbort?.abort(); }, options.connectTimeoutMs ?? 20000);
              let response: Response;
              try {
                response = await (options.send ?? egressFetch)('youtube', address, {
                  egress: options.egress,
                  background: false,
                  manualRedirect: true,
                  signal: requestAbort.signal,
                  headers: { Range: `bytes=${cursor}-${targetEnd}` },
                });
              } catch (e) {
                clearTimeout(timeout);
                combined.removeEventListener('abort', relayAbort);
                requestAbort = undefined;
                if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
                if (isEgressError(e)) throw e;
                if (await retryNoBytes(controller)) return;
                continue;
              }
              clearTimeout(timeout);
              combined.removeEventListener('abort', relayAbort);
              if (response.status >= 300 && response.status < 400) {
                if (hops++ >= 3) throw error('The stream redirected too many times. Resolve the video again.');
                const location = response.headers.get('location');
                if (!location) throw error('The stream redirect had no address.');
                address = new URL(location, address).href;
                await response.body?.cancel();
                continue;
              }
              if (response.status === 403 && expired(address) && options.refresh && refreshedAddress !== address) {
                const oldAddress = address;
                const fresh = await options.refresh();
                if (fresh.itag !== info.itag || fresh.audioTrack?.id !== info.audioTrack?.id || fresh.contentLength !== length) throw error('The refreshed stream no longer matches this track. Start a new session.');
                address = fresh.url;
                if (address === oldAddress) throw error('The refreshed stream address is unchanged. Start a new session.');
                refreshedAddress = oldAddress;
                await response.body?.cancel();
                continue;
              }
              if (response.status === 429 || response.status === 403) throw error('The video host refused this stream. Start a new session later.');
              const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
              if (response.status !== 206 || !match || Number(match[1]) !== cursor) throw error('The video host returned an invalid byte range. Start a new session.');
              if (!response.body) {
                if (await retryNoBytes(controller)) return;
                continue;
              }
              reader = response.body.getReader();
            }
            let idle: ReturnType<typeof setTimeout> | undefined;
            const activeReader = reader;
            if (!activeReader) continue;
            let next: Awaited<ReturnType<typeof activeReader.read>>;
            try {
              next = await Promise.race([
                activeReader.read(),
                new Promise<never>((_, reject) => {
                  idle = setTimeout(() => { reject(error('The video stream stalled.')); }, options.idleTimeoutMs ?? 20000);
                }),
              ]);
            } catch (e) {
              if (idle) clearTimeout(idle);
              await clearRequest();
              if (combined.aborted) throw new DOMException('Aborted', 'AbortError');
              if (isEgressError(e)) throw e;
              if (await retryNoBytes(controller)) return;
              continue;
            }
            if (idle) clearTimeout(idle);
            if (next.done) {
              await clearRequest();
              if (cursor > requestedEnd) { controller.close(); return; }
              if (await retryNoBytes(controller)) return;
              continue;
            }
            if (!next.value.byteLength) continue;
            cursor += next.value.byteLength;
            noBytes = 0;
            if (cursor > requestedEnd + 1) throw error('The video host returned more bytes than requested.');
            controller.enqueue(next.value as Uint8Array);
            if (cursor > requestedEnd) { await clearRequest(); controller.close(); }
            return;
          }
        } catch (e) {
          controller.error(e);
        }
      },
      async cancel() {
        localAbort.abort();
        combined.removeEventListener('abort', abortCurrent);
        await clearRequest();
      },
    });
    async function retryNoBytes(controller: ReadableStreamDefaultController<Uint8Array>) {
      noBytes++;
      if (noBytes >= 2) throw error('The video host returned no bytes twice. Start a new session.');
      if (cursor > requestedEnd) { controller.close(); return true; }
      return false;
    }
    return stream;
  } };
}

function isEgressError(value: unknown): boolean {
  return value instanceof EgressError || (value instanceof Error && value.name === 'EgressError');
}

export interface RelaySession { id: string; expiresAt: number; duration?: number; live?: boolean; video?: string; audience?: 'adult'|'child'; route?: string; tracks: Map<string, Track>; notBefore: number; liveHls?: LiveState; transcripts?: Map<string, unknown>; transcriptPending?: Map<string, Promise<unknown>> }
const sessions = new Map<string, RelaySession>();
export function addSession(session: Omit<RelaySession, 'id'> & { id?: string }) {
  while (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
  const id = session.id ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const value = { ...session, id, transcripts: new Map<string, unknown>(), transcriptPending: new Map<string, Promise<unknown>>() } as RelaySession; sessions.set(id, value); return value;
}
export function getSession(id: string) { const value = sessions.get(id); if (!value || value.expiresAt <= Date.now()) { sessions.delete(id); return undefined; } return value; }
export function resetRelayForTests() { sessions.clear(); }
