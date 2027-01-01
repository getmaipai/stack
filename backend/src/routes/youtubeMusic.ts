import { createRoute, z } from '@hono/zod-openapi';
import { apiRouter } from '@maipai/core/src/openapi';
import type { AppEnv } from '@/types';
import { failure } from '@/routes/youtubeBrowse';
import { createStackYouTubeReader } from '@/youtube/stackReader';

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const Track = z.object({
  id: z.string(),
  title: z.string(),
  artist: z.string().optional(),
  album: z.string().optional(),
  duration: z.string().optional(),
  thumbnails: z.array(z.string()).optional(),
  explicit: z.boolean(),
});

export const youtubeMusicRoutes = apiRouter<AppEnv>();
let readerFactory = createStackYouTubeReader;

export function __setYouTubeMusicForTests(next: typeof createStackYouTubeReader | null): void {
  readerFactory = next ?? createStackYouTubeReader;
}

const search = createRoute({
  method: 'post',
  path: '/music/search',
  tags: ['YouTube Music'],
  summary: 'Search songs',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            query: z.string().min(1).max(200),
            audience: z.enum(['adult', 'child']).default('child'),
            egress: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { content: { 'application/json': { schema: z.object({ items: z.array(Track) }) } }, description: 'Song results' },
    503: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Music search failed' },
  },
});

youtubeMusicRoutes.openapi(search, async (c: any) => {
  const body = c.req.valid('json');
  try {
    const reader = readerFactory({ egress: body.egress, background: false });
    const items = await reader.musicSearch(body.query, body.audience);
    return c.json({ items: body.audience === 'child' ? items.filter((item: any) => !item.explicit) : items }, 200);
  } catch (error) {
    return failure(c, error);
  }
});

const radio = createRoute({
  method: 'post',
  path: '/music/radio',
  tags: ['YouTube Music'],
  summary: 'Read a seeded radio tracklist',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            video: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
            audience: z.enum(['adult', 'child']).default('child'),
            continuation: z.string().min(1).optional(),
            egress: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: z.object({ items: z.array(Track), continuation: z.string().optional() }) } },
      description: 'Radio tracks',
    },
    503: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Radio read failed' },
  },
});

youtubeMusicRoutes.openapi(radio, async (c: any) => {
  const body = c.req.valid('json');
  try {
    const reader = readerFactory({ egress: body.egress, background: false });
    const page = await reader.musicRadio(body.video, body.continuation, body.audience);
    const items = body.audience === 'child' ? page.items.filter((item: any) => !item.explicit) : page.items;
    return c.json({ items, ...(page.continuation ? { continuation: page.continuation } : {}) }, 200);
  } catch (error) {
    return failure(c, error);
  }
});
