import { describe, expect, test } from "bun:test";
import { createYouTubeFallback } from "@/youtube/fallback";
import { YouTubeReadError } from "@/youtube/errors";
import type { Runner } from "@/media/run";
const output = JSON.stringify({ id: "abc", title: "Fixture", uploader: "Channel", duration: 12, thumbnails: [] });
describe("YouTube fallback", () => {
 test("uses yt-dlp once for transient failures with safe flags and maps a video", async () => {
  let calls = 0; let argv: string[] = [];
  const runner: Runner = async (args) => { calls++; argv = args; return { code: 0, stdout: output, stderr: "", aborted: false }; };
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", runner, startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any });
  const fn = fallback.wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0] }));
  expect((await fn("abc")).title).toBe("Fixture"); expect(calls).toBe(1);
  expect(argv).toContain("--ignore-config"); expect(argv).toContain("--js-runtimes"); expect(argv).toContain("node");
 });
 test("does not use fallback for blocks or continuation reads", async () => {
  let calls = 0; const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => { calls++; return { code: 0, stdout: output, stderr: "", aborted: false }; } });
  const fn = fallback.wrap("channel", async () => { throw new YouTubeReadError("sign_in", "blocked"); }, (args) => ({ input: args[0], read: args[1] }));
  await expect(fn("UCfixture")).rejects.toBeInstanceOf(YouTubeReadError); expect(calls).toBe(0);
 });
 test("child reads use embedded client and channel tabs map to encoded channel paths", async () => {
  let argv: string[] = [];
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async (args) => { argv = args; return { code: 0, stdout: JSON.stringify({ entries: [] }), stderr: "", aborted: false }; } });
  const channel = fallback.wrap("channel", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0], read: args[1] }));
  await channel("UC fixture", { audience: "child", tab: "live" });
  expect(argv).toContain("youtube:player_client=web_embedded");
  expect(argv.at(-1)).toBe("https://www.youtube.com/channel/UC%20fixture/streams");
 });
 test("stderr block throws and harmless warning succeeds", async () => {
  const make = (code: number, stderr: string) => createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => ({ code, stdout: output, stderr, aborted: false }) }).wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0] }));
  await expect(make(1, "ERROR: Sign in to confirm you are not a bot")("abc")).rejects.toBeInstanceOf(YouTubeReadError);
  expect((await make(0, "WARNING: [youtube] log in to see all formats")("abc")).title).toBe("Fixture");
 });
 test("video fallback maps eligible VTT captions and combines child client with proof token", async () => {
  let argv: string[] = [];
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async (args) => { argv = args; return { code: 0, stdout: JSON.stringify({ id: "abc", subtitles: { en: [{ ext: "srv3", url: "https://fixture.invalid/a.srv3" }, { ext: "vtt", url: "https://fixture.invalid/a.vtt" }, { ext: "vtt", url: "https://fixture.invalid/a.vtt?tlang=fr" }] }, automatic_captions: { de: [{ ext: "vtt", url: "https://fixture.invalid/b.vtt" }, { ext: "vtt", url: "https://fixture.invalid/live_chat.vtt" }] } }), stderr: "", aborted: false }; } });
  const video = fallback.wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0], read: args[1] }));
  const result = await video("abcdefghijk", { audience: "child", poToken: "proof" });
  expect(result.captions).toEqual([{ language: "en", url: "https://fixture.invalid/a.vtt", autoGenerated: false }, { language: "de", url: "https://fixture.invalid/b.vtt", autoGenerated: true }]);
  expect(argv).toContain("youtube:player_client=web_embedded;po_token=web_embedded.player+proof");
 });
 test("captions are read by yt-dlp directly", async () => {
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: async () => ({ code: 0, stdout: JSON.stringify({ id: "abc", subtitles: { en: [{ ext: "vtt", url: "https://fixture.invalid/timedtext?fmt=vtt" }] } }), stderr: "", aborted: false }) });
  expect(await fallback.captions("abcdefghijk")).toEqual([{ language: "en", url: "https://fixture.invalid/timedtext?fmt=vtt", autoGenerated: false }]);
 });
});
