import { afterEach, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { __resetEgressForTests } from "@/egress/store";
import { resetServiceWallForTests } from "@/egress/serviceWall/wall";
import { parseStreams } from "@/youtube/streams";
import { parseVideo } from "@/youtube/parsers";
import { classifyPlayerStatus, YouTubeReadError } from "@/youtube/errors";
import { createStackYouTubeReader, __setYouTubeFallbackOptionsForTests, youtubePlayCounts, __resetYouTubePlayCountsForTests } from "@/youtube/stackReader";

afterEach(() => { __setYouTubeFallbackOptionsForTests(null); __resetYouTubePlayCountsForTests(); db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetServiceWallForTests(); });

const audio = (itag: number, id: string, extra: Record<string, unknown>, xtags?: string) => ({
  itag, mimeType: 'audio/mp4; codecs="mp4a.40.2"', contentLength: "10",
  url: `https://media.invalid/a?n=${itag}${xtags ? `&xtags=${encodeURIComponent(xtags)}` : ""}`,
  audioTrack: { id, ...extra },
});

test("the original audio track is marked, even when a dub is the default", () => {
  const { streams } = parseStreams({
    playabilityStatus: { status: "OK" },
    streamingData: { adaptiveFormats: [
      audio(1, "es-US.3", { displayName: "Spanish", audioIsDefault: true }, "acont=dubbed-auto:lang=es-US"),
      audio(2, "en-US.4", { displayName: "English", audioIsDefault: false }, "acont=original:lang=en-US"),
      audio(3, "fr.5", { displayName: "French (original)", audioIsDefault: false }),
    ] },
  });
  expect(streams.map((s) => s.original === true)).toEqual([false, true, true]);
});

test("each refusal has its own reason", () => {
  expect(classifyPlayerStatus("UNPLAYABLE", "Join this channel to get access to members-only content")).toBe("members");
  expect(classifyPlayerStatus("UNPLAYABLE", "This video requires payment to watch")).toBe("paid");
  expect(classifyPlayerStatus("LIVE_STREAM_OFFLINE", "Premieres in 2 hours")).toBe("upcoming");
  expect(classifyPlayerStatus("LIVE_STREAM_OFFLINE", "This live event will begin in 3 days")).toBe("upcoming");
  expect(classifyPlayerStatus("LIVE_STREAM_OFFLINE", "The stream is offline")).toBe("live");
});

test("a premiere carries its start time", () => {
  let thrown: unknown;
  try {
    parseVideo({ playabilityStatus: { status: "LIVE_STREAM_OFFLINE", reason: "Premieres in 2 hours", liveStreamability: { liveStreamabilityRenderer: { offlineSlate: { liveStreamOfflineSlateRenderer: { scheduledStartTime: "1800000000" } } } } } });
  } catch (error) { thrown = error; }
  expect((thrown as YouTubeReadError).kind).toBe("upcoming");
  expect((thrown as YouTubeReadError).startsAt).toBe("2027-01-15T08:00:00.000Z");
});

const player = (formats: unknown[]) => ({ playabilityStatus: { status: "OK" }, videoDetails: { videoId: "fixture0001", title: "Fixture", author: "Juniper", lengthSeconds: "12" }, streamingData: { adaptiveFormats: formats } });

test("one play is one library read, or a library read plus the backup, and both are counted", async () => {
  let reads = 0, backups = 0;
  __setYouTubeFallbackOptionsForTests({ toolPath: async () => "/fixture/yt-dlp", nodePath: async () => "/fixture/node", runner: (async () => { backups++; return { code: 0, stdout: JSON.stringify({ id: "fixture0001", duration: 12, formats: [{ protocol: "https", url: "https://media.invalid/a", filesize: 100, format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none" }] }), stderr: "", aborted: false }; }) as any } as any);
  let formats: unknown[] = [{ itag: 137, mimeType: 'video/mp4; codecs="avc1"', contentLength: "5", url: "https://media.invalid/v" }];
  const reader = createStackYouTubeReader({ send: (async () => { reads++; return new Response(JSON.stringify(player(formats)), { status: 200 }); }) as any });
  await reader.streams("fixture0001");
  expect([reads, backups]).toEqual([1, 0]);
  formats = [{ itag: 137, mimeType: 'video/mp4; codecs="avc1"' }];
  await reader.streams("fixture0001");
  expect([reads, backups]).toEqual([2, 1]);
  expect(youtubePlayCounts()).toEqual({ library: 1, backup: 1 });
});
