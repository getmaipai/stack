import { expect, test } from "bun:test";
import { findChannelHeader } from "../../src/youtube/reader";

test("a channel header keeps its subscriber count as plain text from both header shapes", () => {
  expect(findChannelHeader({ header: { c4TabbedHeaderRenderer: { channelId: "UC1", title: "Bramble", subscriberCountText: { simpleText: "12K subscribers" } } } }).subscribers).toBe("12K subscribers");
  expect(findChannelHeader({ header: { pageHeaderRenderer: { pageTitle: "Bramble", content: { metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: "@bramble" } }, { text: { content: "3.4K subscribers" } }] }] } } } } } }).subscribers).toBe("3.4K subscribers");
});
