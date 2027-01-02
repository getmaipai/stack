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
  return { streams, prerollMs: parsePrerollMs(raw) };
}

/** The wait YouTube expects before media is asked for (its skippable advertisement slot), capped at 30 s. */
export function parsePrerollMs(raw: unknown): number {
  const root = (raw ?? {}) as Record<string, any>;
  // This ad-slot shape is unverified against the service.
  let prerollMs = 0;
  const visit = (value: any) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const meta = value.adSlotRenderer?.adSlotMetadata;
    if (meta?.triggerEvent === 'SLOT_TRIGGER_EVENT_BEFORE_CONTENT') {
      const found: number[] = [];
      const scan = (x: any) => { if (!x || typeof x !== 'object') return; if (Array.isArray(x)) { x.forEach(scan); return; } for (const [k,v] of Object.entries(x)) { if ((k === 'skipOffsetMilliseconds' || k === 'durationMilliseconds') && Number.isFinite(Number(v))) found.push(Number(v)); scan(v); } };
      scan(meta); prerollMs = Math.max(prerollMs, ...found);
    }
    Object.values(value).forEach(visit);
  };
  visit(root.adSlots);
  return Math.min(30000, Math.max(0, prerollMs));
}
