import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { __setServiceWallForTests, ServiceWall } from "@/egress/serviceWall/wall";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createYouTubeFallback } from "@/youtube/fallback";
import { YouTubeReadError, NoPlainAddressError } from "@/youtube/errors";
import type { Runner } from "@/media/run";
import { sanitizeLogText } from "@/lib/log";
const output = JSON.stringify({ id: "abc", title: "Fixture", uploader: "Channel", duration: 12, thumbnails: [] });
let wallRoot = "";
beforeEach(() => { wallRoot = mkdtempSync(join(tmpdir(), "yt-fallback-wall-")); __setServiceWallForTests(new ServiceWall({ file: join(wallRoot, "wall.json"), spacing: false })); });
afterEach(() => rmSync(wallRoot, { recursive: true, force: true }));
describe("YouTube fallback", () => {
 test("log sanitizer removes addresses and proof tokens and caps text", () => {
  const value = sanitizeLogText("https://user:pass@host.invalid/watch?v=secret po_token=abc123 socks5://name:pw@proxy.invalid:9 " + "x".repeat(400));
  expect(value).not.toContain("host.invalid"); expect(value).not.toContain("abc123"); expect(value).not.toContain("name:pw"); expect(value.length).toBe(300);
 });
 test("streams maps only exact-size https media formats", async () => {
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => ({ code: 0, stderr: "", aborted: false, stdout: JSON.stringify({ id: "fixture0001", duration: 12, formats: [
   { protocol: "https", url: "https://media.invalid/a", filesize: 100, format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none", width: 1280, height: 720, fps: 30, tbr: 800 },
   { protocol: "https", url: "https://media.invalid/b", filesize_approx: 200, format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a", language: "en", format_note: "English", language_preference: 1 },
   { protocol: "m3u8_native", url: "https://media.invalid/c", filesize: 300, format_id: "18", ext: "mp4" },
   { protocol: "https", url: "https://media.invalid/d", filesize: 400, format_id: "137-drc", ext: "mp4" },
  ] }) }) });
  const result = await fallback.streams("fixture0001");
  expect(result.streams.map((x: any) => x.itag)).toEqual([137]);
  expect(result.streams[0]).toMatchObject({ mimeType: "video/mp4", codecs: "avc1", contentLength: 100, width: 1280, height: 720, fps: 30, bitrate: 800000 });
 });
 test("streams without a usable format throw NoPlainAddressError", async () => {
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => ({ code: 0, stderr: "", aborted: false, stdout: JSON.stringify({ id: "fixture0001", formats: [] }) }) });
  await expect(fallback.streams("fixture0001")).rejects.toBeInstanceOf(NoPlainAddressError);
 });
 test("uses yt-dlp once for transient failures with safe flags and maps a video", async () => {
  let calls = 0; let argv: string[] = [];
  const runner: Runner = async (args) => { calls++; argv = args; return { code: 0, stdout: output, stderr: "", aborted: false }; };
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", runner, startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any });
  const fn = fallback.wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0] }));
  expect((await fn("abc")).title).toBe("Fixture"); expect(calls).toBe(1);
  expect(argv).toContain("--ignore-config"); expect(argv).toContain("--js-runtimes"); expect(argv).toContain("node:/fixture/node");
 });
 test("does not use fallback for blocks or continuation reads", async () => {
  let calls = 0; const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => { calls++; return { code: 0, stdout: output, stderr: "", aborted: false }; } });
  const fn = fallback.wrap("channel", async () => { throw new YouTubeReadError("sign_in", "blocked"); }, (args) => ({ input: args[0], read: args[1] }));
  await expect(fn("UCfixture")).rejects.toBeInstanceOf(YouTubeReadError); expect(calls).toBe(0);
 });
 test("child reads use embedded client and channel tabs map to encoded channel paths", async () => {
  let argv: string[] = [];
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async (args) => { argv = args; return { code: 0, stdout: JSON.stringify({ entries: [] }), stderr: "", aborted: false }; } });
  const channel = fallback.wrap("channel", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0], read: args[1] }));
  await channel("UC fixture", { audience: "child", tab: "live" });
  expect(argv).toContain("youtube:player_client=web_embedded");
  expect(argv.at(-1)).toBe("https://www.youtube.com/channel/UC%20fixture/streams");
 });
 test("stderr block throws and harmless warning succeeds", async () => {
  const make = (code: number, stderr: string) => createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => ({ code, stdout: output, stderr, aborted: false }) }).wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0] }));
  await expect(make(1, "ERROR: Sign in to confirm you are not a bot")("abc")).rejects.toBeInstanceOf(YouTubeReadError);
  __setServiceWallForTests(new ServiceWall({ file: join(wallRoot, "fresh-wall.json"), spacing: false }));
  expect((await make(0, "WARNING: [youtube] log in to see all formats")("abc")).title).toBe("Fixture");
 });
 test("video fallback maps eligible VTT captions and combines child client with proof token", async () => {
  let argv: string[] = [];
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async (args) => { argv = args; return { code: 0, stdout: JSON.stringify({ id: "abc", subtitles: { en: [{ ext: "srv3", url: "https://fixture.invalid/a.srv3" }, { ext: "vtt", url: "https://fixture.invalid/a.vtt" }, { ext: "vtt", url: "https://fixture.invalid/a.vtt?tlang=fr" }] }, automatic_captions: { de: [{ ext: "vtt", url: "https://fixture.invalid/b.vtt" }, { ext: "vtt", url: "https://fixture.invalid/live_chat.vtt" }] } }), stderr: "", aborted: false }; } });
  const video = fallback.wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0], read: args[1] }));
  const result = await video("abcdefghijk", { audience: "child", poToken: "proof" });
  expect(result.captions).toEqual([{ language: "en", url: "https://fixture.invalid/a.vtt", autoGenerated: false }, { language: "de", url: "https://fixture.invalid/b.vtt", autoGenerated: true }]);
  expect(argv).toContain("youtube:player_client=web_embedded;po_token=web_embedded.player+proof");
 });
 test("captions are read by yt-dlp directly", async () => {
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => ({ code: 0, stdout: JSON.stringify({ id: "abc", subtitles: { en: [{ ext: "vtt", url: "https://fixture.invalid/timedtext?fmt=vtt" }] } }), stderr: "", aborted: false }) });
  expect(await fallback.captions("abcdefghijk")).toEqual([{ language: "en", url: "https://fixture.invalid/timedtext?fmt=vtt", autoGenerated: false }]);
 });
});
