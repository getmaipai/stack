import { classifyPlayerStatus, YouTubeReadError } from './errors.js';

export type Item = { id: string; type: 'video' | 'channel' | 'playlist' | 'comment'; title?: string; author?: string; url?: string; text?: string; duration?: string; views?: string; published?: string; subscribers?: string; thumbnails?: string[]; channel_id?: string; short?: true };
export type Page = { items: Item[]; continuation?: string; altered?: boolean };
const obj = (v: unknown): Record<string, any> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : undefined;
const text = (v: any): string | undefined => typeof v === 'string' ? v : typeof v?.content === 'string' ? v.content : typeof v?.simpleText === 'string' ? v.simpleText : Array.isArray(v?.runs) ? v.runs.map((r: any) => r?.text || '').join('') : undefined;
const thumb = (v: any): string[] => Array.isArray(v?.thumbnails) ? v.thumbnails.flatMap((t: any) => typeof t?.url === 'string' ? [t.url] : []) : [];
const renderers = new Set(['videoRenderer', 'compactVideoRenderer', 'gridVideoRenderer', 'channelRenderer', 'gridChannelRenderer', 'playlistRenderer', 'gridPlaylistRenderer', 'reelItemRenderer', 'playlistVideoRenderer', 'commentRenderer', 'commentViewModel', 'lockupViewModel', 'shortsLockupViewModel', 'continuationItemRenderer']);

function lockupItem(v: any): Item | undefined {
  const meta = v.metadata?.lockupMetadataViewModel;
  const contentType = String(v.contentType || '').toUpperCase();
  const type = contentType.includes('PLAYLIST') ? 'playlist' : contentType.includes('CHANNEL') ? 'channel' : 'video';
  const id = v.contentId;
  if (typeof id !== 'string') return;
  const owner = v.rendererContext?.commandContext?.onTap?.innertubeCommand?.browseEndpoint?.browseId;
  const images = v.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.image?.sources;
  const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows ?? meta?.metadataRows ?? [];
  const rowText = (row: any) => (row?.metadataParts ?? []).map((part: any) => text(part?.text)).filter((value: any): value is string => typeof value === 'string').join('');
  const metadata = Array.isArray(rows) ? rows.map(rowText).filter((value: any): value is string => typeof value === 'string') : [];
  const videoRow = metadata.find((value) => /\bviews?\b/i.test(value));
  const publishedRow = metadata.find((value) => /\b(ago|streamed|premiered|yesterday|today)\b/i.test(value));
  const author = metadata.find((value) => !/\bviews?\b|\b(ago|streamed|premiered|yesterday|today)\b|\b\d{1,2}:\d{2}\b/i.test(value));
  const duration = metadata.find((value) => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(value));
  return { id, type, title: text(meta?.title?.content), ...(type === 'video' && author ? { author } : {}), ...(type === 'video' && duration ? { duration } : {}), ...(videoRow ? { views: videoRow } : {}), ...(publishedRow ? { published: publishedRow } : {}), ...(typeof owner === 'string' && owner.startsWith('UC') ? { channel_id: owner } : {}), ...(Array.isArray(images) ? { thumbnails: images.map((image: any) => image.url).filter((url: any) => typeof url === 'string') } : {}) };
}

const videoFields = (v: any) => ({ views: text(v.shortViewCountText) ?? text(v.viewCountText), published: text(v.publishedTimeText) });

export function parsePage(raw: unknown): Page {
  const root = obj(raw); if (!root) return { items: [] };
  const items: Item[] = []; const seen = new Set<string>(); let continuation: string | undefined;
  const add = (item?: Item) => { if (!item) return; const key = `${item.type}:${item.id}`; if (!seen.has(key)) { seen.add(key); items.push(item); } };
  const visit = (node: unknown): void => {
    const n = obj(node); if (!n) return;
    for (const [key, value] of Object.entries(n)) {
      // Reply threads carry their own tokens, which must not replace the page's next token.
      if (key === 'commentRepliesRenderer') continue;
      if (key === 'frameworkUpdates') {
        const mutations = value?.entityBatchUpdate?.mutations;
        if (Array.isArray(mutations)) for (const mutation of mutations) {
          const p = mutation?.payload?.commentEntityPayload?.properties;
          if (p && typeof p.commentId === 'string') add({ id: p.commentId, type: 'comment', text: text(p.content?.content), author: text(mutation.payload.commentEntityPayload.author?.displayName) });
        }
      }
      if (renderers.has(key)) {
        const v = obj(value);
        if (v && key === 'continuationItemRenderer') continuation = v.continuationEndpoint?.continuationCommand?.token || v.button?.buttonRenderer?.command?.continuationCommand?.token || continuation;
        else if (v && key === 'lockupViewModel') add(lockupItem(v));
        else if (v && key === 'shortsLockupViewModel') {
          const id = v.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId;
          if (typeof id === 'string') add({ id, type: 'video', title: text(v.overlayMetadata?.primaryText?.content), short: true });
        } else if (v && key === 'reelItemRenderer') add({ id: v.videoId, type: 'video', title: text(v.headline || v.title), duration: text(v.lengthText), thumbnails: thumb(v.thumbnail), short: true });
        else if (v && key === 'playlistVideoRenderer') add({ id: v.videoId, type: 'video', title: text(v.title), author: text(v.shortBylineText), duration: text(v.lengthText), ...videoFields(v), thumbnails: thumb(v.thumbnail), ...(typeof v.shortBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId === 'string' ? { channel_id: v.shortBylineText.runs[0].navigationEndpoint.browseEndpoint.browseId } : {}) });
        else if (v && (key === 'commentRenderer' || key === 'commentViewModel')) {
          const comment = v.comment || v;
          const id = v.commentId || v.comment_id || v.entityKey || v.commentKey;
          if (typeof id === 'string') add({ id, type: 'comment', text: text(comment.contentText || comment.content), author: text(comment.authorText || comment.author?.displayName) });
        } else if (v) {
          const type = key.toLowerCase().includes('channel') ? 'channel' : key.toLowerCase().includes('playlist') ? 'playlist' : 'video';
          const id = type === 'channel' ? v.channelId : type === 'playlist' ? v.playlistId : v.videoId;
          if (typeof id === 'string') add({ id, type, title: text(v.title || v.headline), author: text(v.ownerText || v.shortBylineText || v.authorText), duration: text(v.lengthText), ...(type === 'video' ? videoFields(v) : {}), ...(type === 'channel' ? { subscribers: text(v.subscriberCountText) } : {}), thumbnails: thumb(v.thumbnail || v.thumbnailRenderer?.thumbnail), ...(typeof v.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId === 'string' ? { channel_id: v.ownerText.runs[0].navigationEndpoint.browseEndpoint.browseId } : {}) });
        }
      }
      if (Array.isArray(value)) value.forEach(visit); else visit(value);
    }
  };
  visit(root); return { items, continuation };
}

function scheduledStart(root: any, status: any): string | undefined {
  const slate = status?.liveStreamability?.liveStreamabilityRenderer?.offlineSlate?.liveStreamOfflineSlateRenderer?.scheduledStartTime;
  const micro = root.microformat?.playerMicroformatRenderer?.liveBroadcastDetails?.startTimestamp;
  const at = /^\d+$/.test(String(slate ?? '')) ? Number(slate) * 1000 : Date.parse(String(micro ?? ''));
  return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : undefined;
}

export function parseVideo(raw: unknown) {
  const root = obj(raw); if (!root) throw new YouTubeReadError('transient', 'Unreadable video response');
  const status = obj(root.playabilityStatus); const reason = status?.reason || status?.messages?.join(' ') || status?.status;
  if (status?.status && status.status !== 'OK') {
    const kind = classifyPlayerStatus(status.status, reason) || 'gone';
    const error = new YouTubeReadError(kind, String(reason || status.status));
    if (kind === 'upcoming' || kind === 'live') error.startsAt = scheduledStart(root, status);
    throw error;
  }
  const details = obj(root.videoDetails) || {}; const micro: any = obj(root.microformat)?.playerMicroformatRenderer || {};
  const captions = obj(root.captions)?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const storyboardSpec = obj(root.storyboards)?.playerStoryboardSpecRenderer?.spec;
  const live = details.isLive === true || micro.liveBroadcastDetails?.isLiveNow === true;
  const upcoming = details.isUpcoming === true || (!!micro.liveBroadcastDetails?.startTimestamp && !micro.liveBroadcastDetails?.isLiveNow);
  // The creator's "includes paid promotion" notice, which the player draws over the video.
  const paid_promotion = !!obj(root.paidContentOverlay)?.paidContentOverlayRenderer;
  return { paid_promotion, id: details.videoId, title: details.title, channel: details.author, duration: details.lengthSeconds ? Number(details.lengthSeconds) : undefined, views: details.viewCount ? Number(details.viewCount) : undefined, description: details.shortDescription, thumbnails: thumb({ thumbnails: details.thumbnail?.thumbnails }), live, upcoming, isLive: details.isLive, isUpcoming: details.isUpcoming, isLiveContent: details.isLiveContent, category: micro.category, publishDate: micro.publishDate, familySafe: micro.isFamilySafe, madeForKids: micro.isMadeForKids, captions: Array.isArray(captions) ? captions.map((c: any) => ({ language: c.languageCode, name: text(c.name), autoGenerated: c.kind === 'asr', url: c.baseUrl })).filter((c: any) => c.language && c.url) : [], storyboardSpec };
}

export function parseStoryboard(spec: unknown) {
  if (typeof spec !== 'string') return [];
  const fields = spec.split('|').filter(Boolean);
  if (fields.length < 2) return [];
  const baseUrl = fields[0]!; const levels = fields.slice(1); const out: { template: string; width: number; height: number; count: number; columns: number; rows: number; interval: number }[] = [];
  levels.forEach((level, index) => {
    const [w, h, count, cols, rows, interval, name, sigh] = level.split('#');
    const numbers = [w, h, count, cols, rows, interval].map(Number);
    if (numbers.some((n) => !Number.isFinite(n)) || numbers[5] === 0) return;
    const template = baseUrl.replace('$L', String(index)).replace('$N', name || '') + `&sigh=${sigh || ''}`;
    out.push({ template, width: numbers[0]!, height: numbers[1]!, count: numbers[2]!, columns: numbers[3]!, rows: numbers[4]!, interval: numbers[5]! });
  });
  return out;
}

export function parseChapters(raw: unknown) {
  const root = obj(raw); if (!root) return [];
  const out: { title: string; startMs: number; thumbnails: string[] }[] = [];
  const visit = (node: unknown): void => {
    const n = obj(node); if (!n) return;
    for (const [key, value] of Object.entries(n)) {
      if (key === 'chapterRenderer' || key === 'macroMarkersListItemRenderer') {
        const v = obj(value); const startMs = Number(v?.timeRangeStartMillis);
        if (v && Number.isFinite(startMs) && typeof text(v.title) === 'string') out.push({ title: text(v.title)!, startMs, thumbnails: thumb(v.thumbnail) });
      }
      if (Array.isArray(value)) value.forEach(visit); else visit(value);
    }
  };
  visit(root); return out;
}
