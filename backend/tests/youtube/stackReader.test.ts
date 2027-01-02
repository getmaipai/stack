import { afterEach, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { createStackYouTubeReader, __setYouTubeFallbackOptionsForTests } from "@/youtube/stackReader";
import { YouTubeReadError } from "@/youtube/errors";
import { resetServiceWallForTests, serviceWall } from "@/egress/serviceWall/wall";

afterEach(() => { __setYouTubeFallbackOptionsForTests(null); db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });

test("streams falls back once for cipher-only formats", async () => {
  let calls = 0;
  __setYouTubeFallbackOptionsForTests({ toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", runner: (async () => { calls++; return { code: 0, stdout: JSON.stringify({ id: "fixture0001", duration: 12, formats: [{ protocol: "https", url: "https://media.invalid/a", filesize: 100, format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none" }] }), stderr: "", aborted: false }; }) as any });
  const reader = createStackYouTubeReader({ send: (async () => new Response(JSON.stringify({ playabilityStatus: { status: "OK" }, videoDetails: { videoId: "fixture0001", title: "Fixture", author: "Juniper", lengthSeconds: "12" }, streamingData: { adaptiveFormats: [{ itag: 137, signatureCipher: "s=secret", mimeType: 'video/mp4; codecs="avc1"' }] } }), { status: 200 })) as any });
  const result = await reader.streams("fixture0001");
  expect(calls).toBe(1); expect(result.streams[0]?.itag).toBe(137);
});

test("streams never falls back after a bot check", async () => {
  let calls = 0;
  __setYouTubeFallbackOptionsForTests({ toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", runner: (async () => { calls++; throw new Error("must not run"); }) as any });
  const reader = createStackYouTubeReader({ send: (async () => new Response(JSON.stringify({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" } }), { status: 200 })) as any });
  await expect(reader.streams("fixture0001")).rejects.toMatchObject({ kind: "bot_check" }); expect(calls).toBe(0);
});

test("the Stack reader resolves and exposes one route without contacting a service", () => {
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture") });
  try {
    createRoute({ name: "reader-route", url: `http://127.0.0.1:${proxy.port}` });
    const reader = createStackYouTubeReader({ egress: "reader-route" });
    expect(reader.route).toBe("reader-route");
  } finally { proxy.stop(true); }
});

test("the reader keeps its pinned route and defaults each send to background", async () => {
  createRoute({ name: "reader-route", url: "http://127.0.0.1:1111" });
  const calls: any[] = [];
  const send = async (purpose: any, url: any, options: any) => {
    calls.push({ purpose, url, options });
    return new Response(JSON.stringify({ playabilityStatus: { status: "OK" }, videoDetails: { videoId: "fixture0001", title: "Fixture", author: "Juniper" } }), { status: 200 });
  };
  const reader = createStackYouTubeReader({ egress: "reader-route", send: send as any });
  await reader.video("fixture0001");
  putRule({ match: { kind: "host", pattern: "www.youtube.com" }, route: "direct", strict: false });
  await reader.video("fixture0001");
  expect(calls).toHaveLength(2);
  expect(calls.map((call) => call.purpose)).toEqual(["youtube.check", "youtube.check"]);
  expect(calls.map((call) => call.options.egress)).toEqual(["reader-route", "reader-route"]);
  expect(calls.map((call) => call.options.background)).toEqual([true, true]);
  expect(calls.map((call) => call.options.maxRedirects)).toEqual([0, 0]);
});

test("only the LOGIN_REQUIRED bot check stops the route", async () => {
  createRoute({ name: "reader-route", url: "http://127.0.0.1:1111" });
  const { getRoute } = await import("@/egress/store");
  for (const reason of ["Sign in to confirm your age", "This video is private"]) {
    const nonBlock = createStackYouTubeReader({ egress: "reader-route", send: (async () => new Response(JSON.stringify({ playabilityStatus: { status: "LOGIN_REQUIRED", reason } }), { status: 200 })) as any });
    await expect(nonBlock.video("fixture0001")).rejects.toBeDefined();
    expect(serviceWall().stoppedUntil("youtube", getRoute("reader-route").id)).toBeNull();
  }
  const send = async () => new Response(JSON.stringify({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" } }), { status: 200 });
  const reader = createStackYouTubeReader({ egress: "reader-route", send: send as any });
  await expect(reader.video("fixture0001")).rejects.toMatchObject({ kind: "bot_check" });
  expect(serviceWall().stoppedUntil("youtube", getRoute("reader-route").id)).not.toBeNull();
});
