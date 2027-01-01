import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { youtubeAccountRoutes, __setYouTubeAccountForTests } from "@/routes/youtubeAccount";

const app = new Hono().route("/stack/v1/youtube", youtubeAccountRoutes);
const post = (path: string, body: unknown) => app.request(`/stack/v1/youtube${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const fixture = (continuation?: string) => ({
  responseContext: { serviceTrackingParams: [] },
  contents: {
    twoColumnBrowseResultsRenderer: {
      tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [
        { itemSectionRenderer: { contents: [{ videoRenderer: { videoId: "fixture-video", title: { simpleText: "Fixture video" }, shortBylineText: { simpleText: "Fixture channel" }, lengthSeconds: "123" } }] } },
        ...(continuation ? [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: continuation } } } }] : []),
      ] } } } }],
    },
  },
});
const fake = (reply: (url: string, init: any) => Response | Promise<Response>, calls: any[]) => async (purpose: string, url: string, init: any) => { calls.push({ purpose, url, init }); return reply(url, init); };
afterEach(() => __setYouTubeAccountForTests(null));

test("list pages use bearer auth, TVHTML5, and pass background through the sender", async () => {
  const calls: any[] = [];
  __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify(fixture()), { status: 200 }), calls) as any);
  const response = await post("/account/list", { access_token: "fixture-token", list: "liked", background: true });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ items: [{ kind: "video", id: "fixture-video", title: "Fixture video", channel_title: "Fixture channel", duration_seconds: 123 }], continuation: null, complete: true });
  expect(calls[0].purpose).toBe("youtube"); expect(calls[0].init.background).toBe(true);
  expect(calls[0].init.headers.Authorization).toBe("Bearer fixture-token"); expect(calls[0].init.headers["X-YouTube-Client-Name"]).toBe("7");
});

test("a recognized page with continuation is not complete and an unknown page errors", async () => {
  const calls: any[] = []; __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify(fixture("fixture-next")), { status: 200 }), calls) as any);
  const page = await (await post("/account/list", { access_token: "fixture-token", list: "watch_later" })).json();
  expect(page).toMatchObject({ continuation: "fixture-next", complete: false });
  await post("/account/list", { access_token: "fixture-token", list: "watch_later", continuation: "fixture-next" });
  expect(JSON.parse(calls[1].init.body)).toMatchObject({ continuation: "fixture-next" });
  __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify({ ...fixture(), contents: { sectionListRenderer: { contents: [], continuations: [{ reloadContinuationData: { continuation: "reload-next" } }] } } }), { status: 200 }), calls) as any);
  const reload = await (await post("/account/list", { access_token: "fixture-token", list: "liked" })).json();
  expect(reload).toMatchObject({ continuation: "reload-next", complete: false });
  __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify({ responseContext: { serviceTrackingParams: [] }, contents: { strange: {} } }), { status: 200 }), calls) as any);
  const partial = await post("/account/list", { access_token: "fixture-token", list: "subscriptions" });
  expect(partial.status).toBe(502); expect(await partial.json()).toMatchObject({ code: "upstream_partial" });
});

test("TVHTML5 tiles parse video, channel, and playlist items", async () => {
  const calls: any[] = [];
  const raw = { responseContext: { serviceTrackingParams: [] }, contents: { tiles: [
    { tileRenderer: { contentId: "tile-video", contentType: "TILE_CONTENT_TYPE_VIDEO", metadata: { tileMetadataRenderer: { title: { simpleText: "Tile video" } } } } },
    { tileRenderer: { contentId: "tile-channel", contentType: "TILE_CONTENT_TYPE_CHANNEL", metadata: { tileMetadataRenderer: { title: { simpleText: "Tile channel" } } } } },
    { tileRenderer: { contentId: "tile-playlist", contentType: "TILE_CONTENT_TYPE_PLAYLIST", metadata: { tileMetadataRenderer: { title: { simpleText: "Tile playlist" } } } } },
  ] } };
  __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify(raw), { status: 200 }), calls) as any);
  const response = await post("/account/list", { access_token: "fixture-token", list: "playlists" });
  expect(await response.json()).toEqual({ items: [
    { kind: "video", id: "tile-video", title: "Tile video" },
    { kind: "channel", id: "tile-channel", title: "Tile channel" },
    { kind: "playlist", id: "tile-playlist", title: "Tile playlist" },
  ], continuation: null, complete: true });
});

test("an unsupported item-shaped renderer makes the page incomplete", async () => {
  const calls: any[] = [];
  const raw = { ...fixture(), contents: { section: { videoRenderer: { videoId: "parsed-video", title: { simpleText: "Parsed" } } }, strangeRenderer: { videoId: "unparsed-real-video" } } };
  __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify(raw), { status: 200 }), calls) as any);
  const response = await post("/account/list", { access_token: "fixture-token", list: "liked" });
  expect(await response.json()).toMatchObject({ items: [{ kind: "video", id: "parsed-video" }], complete: false });
});

test("refused tokens are expired and service wall errors keep their codes", async () => {
  const calls: any[] = [];
  __setYouTubeAccountForTests(fake(() => new Response("", { status: 401 }), calls) as any);
  const expired = await post("/account/list", { access_token: "fixture-token", list: "subscriptions" });
  expect(expired.status).toBe(401); expect(await expired.json()).toMatchObject({ code: "expired" });
  const stopped = Object.assign(new Error("wall stopped"), { name: "EgressError", code: "service_stopped", status: 429 });
  __setYouTubeAccountForTests(fake(() => { throw stopped; }, calls) as any);
  const blocked = await post("/account/list", { access_token: "fixture-token", list: "subscriptions" });
  expect(blocked.status).toBe(429); expect(await blocked.json()).toMatchObject({ code: "service_stopped" });
});

test("push mutations use youtubei.js request shapes and response confirmation", async () => {
  const calls: any[] = []; __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify({ responseContext: { serviceTrackingParams: [] } }), { status: 200 }), calls) as any);
  const actions = ["subscribe", "unsubscribe", "like", "unlike", "watch_later_add", "watch_later_remove"] as const;
  for (const action of actions) {
    const response = await post("/account/push", { access_token: "fixture-token", action, id: "fixture-id", background: false });
    expect(response.status).toBe(200);
  }
  const requests = calls.map(({ url, init }) => ({ path: new URL(url).pathname, body: JSON.parse(init.body), background: init.background }));
  expect(requests.map(({ path }) => path)).toEqual([
    "/youtubei/v1/subscription/subscribe", "/youtubei/v1/subscription/unsubscribe", "/youtubei/v1/like/like", "/youtubei/v1/like/removelike", "/youtubei/v1/browse/edit_playlist", "/youtubei/v1/browse/edit_playlist",
  ]);
  expect(requests[0]!.body).toMatchObject({ channelIds: ["fixture-id"], params: "EgIIAhgA" });
  expect(requests[1]!.body).toMatchObject({ channelIds: ["fixture-id"], params: "CgIIAhgA" });
  expect(requests[2]!.body).toMatchObject({ target: { videoId: "fixture-id" }, params: "CgIQAQ%3D%3D" });
  expect(requests[3]!.body).toMatchObject({ target: { videoId: "fixture-id" } });
  expect(requests[4]!.body).toMatchObject({ playlistId: "WL", actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: "fixture-id" }] });
  expect(requests[5]!.body).toMatchObject({ playlistId: "WL", actions: [{ action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: "fixture-id" }] });
  expect(calls[0].init.background).toBe(false);
  __setYouTubeAccountForTests(fake(() => new Response(JSON.stringify({ actions: [{ status: "SUCCESS" }] }), { status: 200 }), calls) as any);
  const failed = await post("/account/push", { access_token: "fixture-token", action: "like", id: "fixture-video" });
  expect(failed.status).toBe(502); expect(await failed.json()).toMatchObject({ code: "push_unconfirmed" });
});

test("403 is an upstream failure, not an expired token", async () => {
  const calls: any[] = [];
  __setYouTubeAccountForTests(fake(() => new Response("", { status: 403 }), calls) as any);
  const response = await post("/account/list", { access_token: "fixture-token", list: "subscriptions" });
  expect(response.status).toBe(502); expect(await response.json()).toMatchObject({ code: "upstream_failed" });
});
