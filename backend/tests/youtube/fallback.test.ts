import { describe, expect, test } from "bun:test";
import { createYouTubeFallback } from "@/youtube/fallback";
import { YouTubeReadError } from "@/youtube/errors";
import type { Runner } from "@/media/run";
const output = JSON.stringify({ id: "abc", title: "Fixture", uploader: "Channel", duration: 12, thumbnails: [] });
describe("YouTube fallback", () => {
 test("uses yt-dlp once for transient failures with safe flags and maps a video", async () => {
  let calls = 0; let argv: string[] = [];
  const runner: Runner = async (args) => { calls++; argv = args; return { code: 0, stdout: output, stderr: "", aborted: false }; };
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", runner });
  const fn = fallback.wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0] }));
  expect((await fn("abc")).title).toBe("Fixture"); expect(calls).toBe(1);
  expect(argv).toContain("--ignore-config"); expect(argv).toContain("--js-runtimes"); expect(argv).toContain("node");
 });
 test("does not use fallback for blocks or continuation reads", async () => {
  let calls = 0; const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", runner: async () => { calls++; return { code: 0, stdout: output, stderr: "", aborted: false }; } });
  const fn = fallback.wrap("channel", async () => { throw new YouTubeReadError("sign_in", "blocked"); }, (args) => ({ input: args[0], read: args[1] }));
  await expect(fn("UCfixture")).rejects.toBeInstanceOf(YouTubeReadError); expect(calls).toBe(0);
 });
 test("child reads use embedded client and channel tabs map to encoded channel paths", async () => {
  let argv: string[] = [];
  const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", runner: async (args) => { argv = args; return { code: 0, stdout: JSON.stringify({ entries: [] }), stderr: "", aborted: false }; } });
  const channel = fallback.wrap("channel", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0], read: args[1] }));
  await channel("UC fixture", { audience: "child", tab: "live" });
  expect(argv).toContain("youtube:player_client=web_embedded");
  expect(argv.at(-1)).toBe("https://www.youtube.com/channel/UC%20fixture/streams");
 });
 test("stderr block throws and harmless warning succeeds", async () => {
  const make = (code: number, stderr: string) => createYouTubeFallback({ route: "direct", exit: "direct", background: true, toolPath: async () => "/fixture/yt-dlp", runner: async () => ({ code, stdout: output, stderr, aborted: false }) }).wrap("video", async () => { throw new YouTubeReadError("transient", "offline"); }, (args) => ({ input: args[0] }));
  await expect(make(1, "ERROR: Sign in to confirm you are not a bot")("abc")).rejects.toBeInstanceOf(YouTubeReadError);
  expect((await make(0, "WARNING: [youtube] log in to see all formats")("abc")).title).toBe("Fixture");
 });
});
