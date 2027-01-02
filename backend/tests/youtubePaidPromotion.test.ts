// The player's own "includes paid promotion" notice is read from the response already fetched for playback.
import { expect, test } from 'bun:test';
import { parseVideo } from '@/youtube/parsers';

const player = (extra: Record<string, unknown>) => ({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'fixture0001', title: 'Fixture', lengthSeconds: '60' }, ...extra });

test('a paid promotion notice is reported, and its absence is not', () => {
  expect(parseVideo(player({ paidContentOverlay: { paidContentOverlayRenderer: { text: { simpleText: 'Includes paid promotion' } } } })).paid_promotion).toBe(true);
  expect(parseVideo(player({})).paid_promotion).toBe(false);
});
