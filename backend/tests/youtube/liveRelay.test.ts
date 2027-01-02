import { afterEach, beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { __setYouTubeRouteDepsForTests } from "@/routes/youtube";
import { resetRelayForTests } from "@/youtube/relay";
import { createYouTubeReader } from "@/youtube/reader";
import { homeViewToken } from "@/lib/adultView";
import { openLive } from "@/youtube/liveRelay";

const HOST = "live.fixture.invalid";
const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",FRAME-RATE=30\nhttp://${HOST}/v720\n#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"\nhttp://${HOST}/v360\n`;
const media = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:40\n#EXT-X-SESSION-DATA:DATA-ID="x",URI="http://${HOST}/secret"\n#EXTINF:5.0,\nhttp://${HOST}/seg40\n#EXTINF:4.5,\nhttp://${HOST}/seg41\n`;
let seen: string[] = [];
let status = 200;

beforeEach(() => {
  seen = []; status = 200;
  const send = async (_purpose: string, url: string) => {
    const path = new URL(url).pathname; seen.push(path);
    return new Response(path === "/master" ? master : path.startsWith("/v") ? media : `bytes-of-${path}`, { status });
  };
  __setYouTubeRouteDepsForTests({
    readerFactory: (() => ({ route: "direct", streams: async () => ({ live: true, streams: [], prerollMs: 0, hlsManifestUrl: `http://${HOST}/master` }) })) as any,
    rangeOptions: { allowUrl: (url) => url.hostname === HOST, send: send as any },
  });
});
afterEach(() => { __setYouTubeRouteDepsForTests(null); resetRelayForTests(); });

const open = () => app.request("/stack/v1/youtube/sessions", { method: "POST", headers: { "content-type": "application/json", "x-maipai-home-token": homeViewToken() }, body: JSON.stringify({ video: "abcdefghijk", audience: "adult" }) });

test("a live video opens a session and plays through relayed playlists and segments", async () => {
  const created = await open();
  expect(created.status).toBe(201);
  const text = await created.text();
  expect(text).not.toContain("fixture.invalid");
  const body = JSON.parse(text) as { session: string; live: boolean; tracks: Array<{ id: string; kind: string; height: number }> };
  expect(body.live).toBe(true);
  expect(body.tracks.map((t) => [t.id, t.kind, t.height])).toEqual([["live-0", "video", 720], ["live-1", "video", 360]]);
  const base = `/stack/v1/youtube/sessions/${body.session}`;
  const top = await (await app.request(`${base}/hls.m3u8`)).text();
  expect(top).toContain("hls/live-0.m3u8"); expect(top).not.toContain("fixture.invalid");
  const list = await (await app.request(`${base}/hls/live-0.m3u8`)).text();
  expect(list).toContain("#EXT-X-MEDIA-SEQUENCE:40");
  expect(list).toContain("../tracks/live-0_s40"); expect(list).toContain("../tracks/live-0_s41");
  expect(list).not.toContain("fixture.invalid"); expect(list).not.toContain("SESSION-DATA");
  const segment = await app.request(`${base}/tracks/live-0_s41`);
  expect(await segment.text()).toBe("bytes-of-/seg41");
  expect((await app.request(`${base}/tracks/live-0_s99`)).status).toBe(404);
  expect(seen).toEqual(["/master", "/v720", "/seg41"]);
});

test("a refused live segment is not asked for again", async () => {
  const { session } = (await (await open()).json()) as { session: string };
  const base = `/stack/v1/youtube/sessions/${session}`;
  await app.request(`${base}/hls/live-0.m3u8`);
  status = 403; seen = [];
  expect((await app.request(`${base}/tracks/live-0_s40`)).status).toBe(503);
  expect(seen).toEqual(["/seg40"]);
});

test("the reader gives a live video's playlist address instead of refusing it", async () => {
  const reader = createYouTubeReader({ fetch: (async () => new Response(JSON.stringify({ playabilityStatus: { status: "OK" }, videoDetails: { videoId: "fixture0001", title: "Live", isLive: true }, streamingData: { hlsManifestUrl: `https://manifest.googlevideo.com/x` } }), { status: 200 })) as any });
  await expect(reader.streams("fixture0001")).resolves.toMatchObject({ live: true, streams: [], hlsManifestUrl: "https://manifest.googlevideo.com/x" });
});

test("after one failed live request the session asks YouTube nothing more", async () => {
  const { session } = (await (await open()).json()) as { session: string };
  const base = `/stack/v1/youtube/sessions/${session}`;
  await app.request(`${base}/hls/live-0.m3u8`);
  status = 404; seen = [];
  await app.request(`${base}/tracks/live-0_s40`);
  status = 200;
  expect((await app.request(`${base}/tracks/live-0_s41`)).status).toBe(503);
  expect((await app.request(`${base}/hls/live-0.m3u8`)).status).toBe(503);
  expect(seen).toEqual(["/seg40"]);
});

test("a live quality with no stated size is not offered", async () => {
  const state = await openLive(`http://${HOST}/master`, { allowUrl: () => true, send: (async () => new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000,CODECS="avc1"\nhttp://${HOST}/unsized\n#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=640x360,CODECS="avc1"\nhttp://${HOST}/v360\n`)) as any });
  expect([...state.variants.values()].map((v) => v.height)).toEqual([360]);
});
