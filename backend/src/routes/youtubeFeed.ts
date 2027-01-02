import { createRoute, z } from '@hono/zod-openapi';
import { apiRouter } from '@maipai/core/src/openapi';
import type { AppEnv } from '@/types';
import { YouTubeReadError } from '@/youtube/errors';
import { feedUrl, readFeed } from '@/youtube/feed';

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const error = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description });
export const youtubeFeedRoutes = apiRouter<AppEnv>();
let readerForTests: typeof readFeed | null = null;
export function __setYouTubeFeedForTests(read: typeof readFeed | null): void { readerForTests = read; }

const feed = createRoute({
  method: 'post', path: '/feed', tags: ['YouTube'], summary: "Read a channel's or playlist's public upload feed",
  request: { body: { content: { 'application/json': { schema: z.object({ channel: z.string().min(1).max(500), background: z.boolean().optional(), egress: z.string().optional() }) } } } },
  responses: {
    200: { content: { 'application/json': { schema: z.object({ channel_id: z.string(), channel_title: z.string(), items: z.array(z.object({ id: z.string(), title: z.string(), published: z.string().nullable(), short: z.boolean() })) }) } }, description: 'The newest uploads the feed lists, in its order' },
    404: error('This address has no feed the Stack can read in one request'),
    422: error('The service refused or has nothing there'),
    503: error('Temporarily unavailable, or the request limits refused it'),
  },
});

youtubeFeedRoutes.openapi(feed, async (c: any) => {
  const body = c.req.valid('json');
  const url = feedUrl(body.channel);
  if (!url) return c.json({ error: 'This address has no upload feed of its own. Use the /channel/ or /playlist address.', code: 'no_feed' }, 404);
  try {
    return c.json(await (readerForTests ?? readFeed)(url, { egress: body.egress, background: body.background ?? false, signal: c.req.raw.signal }), 200);
  } catch (failure) {
    if (failure instanceof YouTubeReadError) return c.json({ error: failure.message, code: failure.kind }, failure.kind === 'transient' ? 503 : 422);
    const code = typeof (failure as any)?.code === 'string' ? (failure as any).code : 'youtube_feed_failed';
    return c.json({ error: failure instanceof Error ? failure.message : 'The Stack could not read the upload list. Try again.', code }, (failure as any)?.status || 503);
  }
});
