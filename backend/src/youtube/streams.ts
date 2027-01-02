import { NoPlainAddressError } from './errors.js';
import { parseVideo } from './parsers.js';

export interface YouTubeStreamInfo {
  itag: number; mimeType: string; codecs: string; width?: number; height?: number; fps?: number;
  bitrate?: number; contentLength: number; url: string;
  audioTrack?: { id?: string; displayName?: string; audioIsDefault?: boolean }; isDrc?: boolean;
  language?: string;
  /** The uploader's own audio, never an automatic dub. */
  original?: boolean;
}

/** YouTube marks the uploader's own track in the address (`xtags`) and often in its name; its default flag can be a dub. */
export function isOriginalAudio(url: string, displayName: unknown): boolean {
  if (typeof displayName === 'string' && /\boriginal\b/i.test(displayName)) return true;
  try { return /(^|:)acont=original(:|$)/.test(new URL(url).searchParams.get('xtags') ?? ''); } catch { return false; }
}

/** The longest wait the Stack will hold a stream for; under the servers' idle timeouts. */
export const MAX_PREROLL_MS = 60_000;

/** yt-dlp's `_get_available_at_timestamp`: the stream addresses answer only after the ads before the video would
 * have played. Every start ad adds its skip offset, or its whole length when it cannot be skipped. */
export function prerollWaitMs(root: Record<string, any>): number {
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  const renderers: any[] = [];
  for (const entry of list(root.adPlacements)) {
    const placement = entry?.adPlacementRenderer;
    if (placement?.config?.adPlacementConfig?.kind === 'AD_PLACEMENT_KIND_START') renderers.push(placement.renderer);
  }
  for (const entry of list(root.adSlots)) {
    const slot = entry?.adSlotRenderer;
    if (slot?.adSlotMetadata?.triggerEvent !== 'SLOT_TRIGGER_EVENT_BEFORE_CONTENT') continue;
    const content = slot.fulfillmentContent?.fulfilledLayout?.playerBytesAdLayoutRenderer?.renderingContent;
    renderers.push(content, ...list(content?.playerBytesSequentialLayoutRenderer?.sequentialLayouts).map((layout) => layout?.playerBytesAdLayoutRenderer?.renderingContent));
  }
  let seconds = 0;
  for (const renderer of renderers) {
    const ad = renderer?.instreamVideoAdRenderer;
    if (!ad) continue;
    const skip = ad.skipOffsetMilliseconds;
    const length = new URLSearchParams(typeof ad.playerVars === 'string' ? ad.playerVars : '').getAll('length_seconds').at(-1);
    const wait = skip !== undefined && skip !== null && Number.isFinite(Number(skip)) ? Number(skip) / 1000 : Number(length);
    if (Number.isFinite(wait) && wait > 0) seconds += wait;
  }
  return Math.min(MAX_PREROLL_MS, Math.round(seconds * 1000));
}

export function parseStreams(raw: unknown): { streams: YouTubeStreamInfo[]; prerollMs: number } {
  parseVideo(raw);
  const root = raw as Record<string, any>;
  const data = root.streamingData || {};
  const streams: YouTubeStreamInfo[] = [];
  const formats = [...(Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : []), ...(Array.isArray(data.formats) ? data.formats : [])];
  for (const f of formats) {
    if (typeof f?.url !== 'string' || !f.url || !/^\d+$/.test(String(f.contentLength ?? ''))) continue;
    const mimeType = typeof f.mimeType === 'string' ? f.mimeType : '';
    const codecs = mimeType.match(/codecs="([^"]+)"/)?.[1] || '';
    streams.push({ itag: Number(f.itag), mimeType: mimeType.split(';')[0] || '', codecs,
      ...(Number.isFinite(Number(f.width)) ? { width: Number(f.width) } : {}), ...(Number.isFinite(Number(f.height)) ? { height: Number(f.height) } : {}),
      ...(Number.isFinite(Number(f.fps)) ? { fps: Number(f.fps) } : {}), ...(Number.isFinite(Number(f.bitrate)) ? { bitrate: Number(f.bitrate) } : {}),
      contentLength: Number(f.contentLength), url: f.url,
      ...(f.audioTrack ? { audioTrack: { ...(typeof f.audioTrack.id === 'string' ? { id: f.audioTrack.id } : {}), ...(typeof f.audioTrack.displayName === 'string' ? { displayName: f.audioTrack.displayName } : {}), ...(typeof f.audioTrack.audioIsDefault === 'boolean' ? { audioIsDefault: f.audioTrack.audioIsDefault } : {}) }, ...(typeof f.audioTrack.id === 'string' ? { language: f.audioTrack.id } : {}) } : {}),
      ...(f.audioTrack && isOriginalAudio(f.url, f.audioTrack.displayName) ? { original: true } : {}),
      ...(typeof f.isDrc === 'boolean' ? { isDrc: f.isDrc } : {}) });
  }
  if (!streams.length) throw new NoPlainAddressError({ totalFormats: formats.length, plainUrl: formats.filter((f: any) => typeof f?.url === 'string' && !!f.url).length, ciphered: formats.filter((f: any) => !!(f?.signatureCipher || f?.cipher)).length, serverAbrStreamingUrl: typeof data.serverAbrStreamingUrl === 'string' && !!data.serverAbrStreamingUrl });
  return { streams, prerollMs: prerollWaitMs(root) };
}
