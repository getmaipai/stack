import { expect, test } from 'bun:test';
import { parseStreams } from '@/youtube/streams';

// The wait is yt-dlp's (_get_available_at_timestamp): every ad before the video adds its skip offset,
// or its length when it cannot be skipped. Hand-written responses; nothing here reaches the network.
const ad = (seconds: number, skipAfterMs?: number) => ({ instreamVideoAdRenderer: { playerVars: `a=1&length_seconds=${seconds}`, ...(skipAfterMs === undefined ? {} : { skipOffsetMilliseconds: skipAfterMs }) } });
const layout = (content: unknown) => ({ playerBytesAdLayoutRenderer: { renderingContent: content } });
const slot = (content: unknown, trigger = 'SLOT_TRIGGER_EVENT_BEFORE_CONTENT') => ({ adSlotRenderer: { adSlotMetadata: { triggerEvent: trigger }, fulfillmentContent: { fulfilledLayout: layout(content) } } });
const placement = (content: unknown, kind = 'AD_PLACEMENT_KIND_START') => ({ adPlacementRenderer: { config: { adPlacementConfig: { kind } }, renderer: content } });
const wait = (extra: Record<string, unknown>) => parseStreams({ playabilityStatus: { status: 'OK' }, streamingData: { formats: [{ itag: 18, mimeType: 'video/mp4; codecs="avc1.64001f"', contentLength: '12', url: 'http://example.com/v' }] }, ...extra }).prerollMs;

test('two ads back to back are added together', () => {
  expect(wait({ adSlots: [slot({ playerBytesSequentialLayoutRenderer: { sequentialLayouts: [layout(ad(15)), layout(ad(20, 5000))] } })] })).toBe(20_000);
});
test('a start ad placement counts too, and later ads do not', () => {
  expect(wait({ adPlacements: [placement(ad(6)), placement(ad(30), 'AD_PLACEMENT_KIND_MILLISECONDS')], adSlots: [slot(ad(5)), slot(ad(30), 'SLOT_TRIGGER_EVENT_LAYOUT_ID_ENTERED')] })).toBe(11_000);
});
test('no ads, no wait; a wild value is held to a minute', () => {
  expect(wait({})).toBe(0);
  expect(wait({ adPlacements: [placement(ad(900))] })).toBe(60_000);
});
