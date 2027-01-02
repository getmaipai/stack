import { rmSync as dropState } from "node:fs";
import { join as statePath } from "node:path";
import { dataDir as stateDir } from "@/lib/paths";
import { resetServiceWallForTests as freshWall } from "@/egress/serviceWall/wall";
import { beforeEach as clean } from "bun:test";
// YT-FEED-01. Hand-written fixtures and fake senders only: nothing here can reach a video service.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "@/app";
import { __setYouTubeFeedForTests } from "@/routes/youtubeFeed";
import { feedUrl, parseFeed, readFeed } from "@/youtube/feed";

const xml = readFileSync(join(import.meta.dir, "fixtures", "feed.xml"), "utf8");
const channel = `UC${"a".repeat(22)}`;
const url = feedUrl(channel)!;
type Send = NonNullable<Parameters<typeof readFeed>[1]["send"]>;

afterEach(() => __setYouTubeFeedForTests(null));

test("ids, titles and publish times, entities decoded once", () => {
  expect(parseFeed(xml)).toEqual({
    channel_id: channel,
    channel_title: "Sage & Nova's Workshop",
    items: [
      { id: "00000000001", title: "A <b> tag &amp; a \u263A", published: "2026-12-30T10:00:00+00:00" , short: false},
      { id: "00000000002", title: "1.50", published: null , short: false},
    ],
  });
});

test("many entities, an empty feed, a document type and a page that is not a feed", () => {
  expect(parseFeed(`<feed><title>${"&amp;".repeat(20_000)}</title></feed>`).channel_title).toHaveLength(20_000);
  expect(parseFeed("<feed><title>Quiet</title></feed>").items).toEqual([]);
  for (const bad of ["<!DOCTYPE feed [<!ENTITY a \"b\">]><feed><title>&a;</title></feed>", "<html><body>Sorry</body></html>", "<feed><entry></feed>"]) {
    expect(() => parseFeed(bad)).toThrow("could not read");
  }
});

test("only addresses whose feed needs no lookup", () => {
  const playlist = `PL${"b".repeat(32)}`;
  expect(url).toBe(`https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`);
  expect(feedUrl(`https://www.youtube.com/channel/${channel}`)).toBe(url);
  expect(feedUrl(`https://www.youtube.com/playlist?list=${playlist}`)).toEndWith(`?playlist_id=${playlist}`);
  expect(feedUrl("https://www.youtube.com/user/sage")).toEndWith("?user=sage");
  for (const value of ["https://www.youtube.com/@sage", "https://www.youtube.com/c/sage", "https://example.com/channel/" + channel, "sage"]) expect(feedUrl(value)).toBeNull();
});

test("one request, background as the caller says, no redirect", async () => {
  const calls: unknown[] = [];
  const send: Send = async (purpose, to, options) => { calls.push([purpose, to, options?.background, options?.maxRedirects]); return new Response(xml); };
  expect((await readFeed(url, { background: true, send })).items).toHaveLength(2);
  expect(calls).toEqual([["youtube", url, true, 0]]);
});

test("a missing feed is gone, a server error is transient, an oversized reply is refused", async () => {
  const reply = (response: Response) => readFeed(url, { background: false, send: async () => response });
  await expect(reply(new Response("", { status: 404 }))).rejects.toMatchObject({ kind: "gone" });
  await expect(reply(new Response("", { status: 500 }))).rejects.toMatchObject({ kind: "transient" });
  await expect(reply(new Response("x".repeat(3 * 1024 * 1024)))).rejects.toThrow("too large");
});

const post = (body: unknown) => app.request("/stack/v1/youtube/feed", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("the route answers with the feed, passes background on, and sends nothing for a handle", async () => {
  const seen: Array<{ url: string; background: boolean }> = [];
  __setYouTubeFeedForTests(async (to, options) => { seen.push({ url: to, background: options.background }); return parseFeed(xml); });
  const done = await post({ channel, background: true });
  expect(done.status).toBe(200);
  expect(((await done.json()) as { channel_id: string }).channel_id).toBe(channel);
  expect((await post({ channel })).status).toBe(200);
  const handle = await post({ channel: "https://www.youtube.com/@sage", background: true });
  expect(handle.status).toBe(404);
  expect(await handle.json()).toMatchObject({ code: "no_feed" });
  expect(seen).toEqual([{ url, background: true }, { url, background: false }]);
});

// The feed read now asks the limiter which exit to use: start each test with no stop left by another file.
clean(() => { dropState(statePath(stateDir, "service-wall.json"), { force: true }); freshWall(); });

test("an upload linked under /shorts/ is marked as a Short", () => {
  const entry = (id: string, path: string) => `<entry><yt:videoId>${id}</yt:videoId><title>t</title><link rel="alternate" href="https://www.youtube.com/${path}"/><published>2026-01-01T00:00:00+00:00</published></entry>`;
  const feed = parseFeed(`<feed xmlns:yt="x"><title>c</title>${entry("aaaaaaaaaaa", "watch?v=aaaaaaaaaaa")}${entry("sssssssssss", "shorts/sssssssssss")}</feed>`);
  expect(feed.items.map((item) => item.short)).toEqual([false, true]);
});
