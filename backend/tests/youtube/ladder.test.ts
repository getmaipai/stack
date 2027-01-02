import { afterEach, expect, test } from "bun:test";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { __setServiceWallForTests, resetServiceWallForTests, ServiceWall } from "@/egress/serviceWall/wall";
import { createYouTubeFallback } from "@/youtube/fallback";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limits } from "@/egress/serviceWall/record";

const tempRoots: string[] = [];
afterEach(() => { resetServiceWallForTests(); resetFixtureHosts(); for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "yt-ladder-")); tempRoots.push(root);
  const wall = new ServiceWall({ file: join(root, "wall.json"), spacing: false }); __setServiceWallForTests(wall);
  addFixtureHost("youtube.com", "youtube");
  return wall;
}
function fallback(runner: (args: string[]) => Promise<any>, exit = "direct") {
  return createYouTubeFallback({ route: "direct", exit, background: false, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: (async (args: string[]) => runner(args)) as any });
}

test.serial("adult video fallback asks its ordered three-client ladder in one yt-dlp run and charges two extra API requests", async () => {
  const wall = setup(); let calls = 0; let argv: string[] = [];
  await fallback(async (args) => { calls++; argv = args; return { code: 0, stderr: "", aborted: false, stdout: JSON.stringify({ id: "fixture0001", formats: [{ protocol: "https", url: "https://media.invalid/a", filesize: 1, format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none" }] }) }; }).streams("fixture0001", { audience: "adult", poToken: "proof" });
  expect(calls).toBe(1); expect(argv).toContain("youtube:player_client=visionos,web,web_embedded;po_token=web.player+proof");
  expect((wall as any).state.counts.reduce((n: number, b: any) => n + b.n, 0)).toBe(2);
});

test.serial("child video fallback asks web_embedded only and charges no extra API requests", async () => {
  const wall = setup(); let argv: string[] = [];
  await fallback(async (args) => { argv = args; return { code: 0, stderr: "", aborted: false, stdout: JSON.stringify({ id: "fixture0001", formats: [{ protocol: "https", url: "https://media.invalid/a", filesize: 1, format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none" }] }) }; }).streams("fixture0001", { audience: "child", poToken: "proof" });
  expect(argv).toContain("youtube:player_client=web_embedded;po_token=web_embedded.player+proof");
  expect((wall as any).state.counts.reduce((n: number, b: any) => n + b.n, 0)).toBe(0);
});

test.serial("a stopped exit refuses before yt-dlp starts", async () => {
  const wall = setup(); wall.reportBlock("youtube", "direct", "bot_check"); let calls = 0;
  await expect(fallback(async () => { calls++; return { code: 0, stderr: "", aborted: false, stdout: "{}" }; }).streams("fixture0001", { audience: "adult" })).rejects.toMatchObject({ code: "service_stopped" });
  expect(calls).toBe(0);
});

test.serial("a capped exit refuses before yt-dlp starts and before opening a relay token", async () => {
  const wall = setup(); let calls = 0; let relayStarts = 0; let tokens = 0;
  wall.charge({ host: "www.youtube.com", purpose: "youtube", exit: "direct", background: false }, limits.daily_cap_household);
  const blocked = createYouTubeFallback({ route: "direct", exit: "direct", background: false, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => { relayStarts++; return { port: 1, stop: async () => {} }; }, issueRelayToken: (() => { tokens++; return { proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null }; }) as any, runner: (async () => { calls++; return { code: 0, stderr: "", aborted: false, stdout: "{}" }; }) as any });
  await expect(blocked.streams("fixture0001", { audience: "adult" })).rejects.toMatchObject({ code: "service_cap" });
  expect(calls).toBe(0); expect(relayStarts).toBe(0); expect(tokens).toBe(0);
});
