import { describe, expect, it } from "bun:test";
import { newestFirst, normaliseFeedUrl, parseFeed } from "./feed";

const rss = (items: string, head = "<title>The Show</title>") => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>${head}<itunes:title>Not this one</itunes:title>${items}</channel></rss>`;

describe("parseFeed", () => {
  it("reads the channel title and an item's guid, title, date and enclosure", () => {
    const feed = parseFeed(rss(`<item><title>Episode &amp; more</title><guid isPermaLink="false">abc-1</guid><pubDate>Wed, 25 Nov 2026 08:00:00 GMT</pubDate><enclosure url="https://cdn.example.com/a.mp3?x=1&amp;y=2" length="1" type="audio/mpeg"/><itunes:duration>10:00</itunes:duration></item>`));
    expect(feed.title).toBe("The Show");
    expect(feed.items).toEqual([{ guid: "abc-1", title: "Episode & more", enclosureUrl: "https://cdn.example.com/a.mp3?x=1&y=2", publishedAt: "2026-11-25T08:00:00.000Z", order: 0 }]);
  });
  it("takes CDATA as written and falls back to the enclosure address when there is no guid", () => {
    const feed = parseFeed(rss(`<item><title><![CDATA[Fish & chips <live>]]></title><enclosure type="audio/mpeg" url='https://cdn.example.com/b.mp3'></enclosure></item>`, "<title><![CDATA[Show & Tell]]></title>"));
    expect(feed.title).toBe("Show & Tell");
    expect(feed.items[0]).toMatchObject({ guid: "https://cdn.example.com/b.mp3", title: "Fish & chips <live>", publishedAt: null });
  });
  it("leaves out an item with no usable enclosure and keeps the order of the others", () => {
    const feed = parseFeed(rss(`<item><title>Text only</title><guid>t</guid></item><item><title>Bad</title><guid>b</guid><enclosure url="ftp://x/y.mp3"/></item><item><title>Good</title><guid>g</guid><enclosure url="https://x.example/g.mp3"/></item>`));
    expect(feed.items.map((i) => [i.guid, i.order])).toEqual([["g", 2]]);
  });
  it("drops a repeated guid", () => {
    const item = `<item><guid>same</guid><enclosure url="https://x.example/1.mp3"/></item>`;
    expect(parseFeed(rss(item + item)).items).toHaveLength(1);
  });
  it("says what is wrong when the address is not a feed", () => {
    expect(() => parseFeed("<html><body>Not found</body></html>")).toThrow(/did not return an RSS podcast feed/);
  });
});

describe("normaliseFeedUrl", () => {
  it("lowercases the scheme and host, drops the default port and the fragment, keeps path and query", () => {
    expect(normaliseFeedUrl(" HTTPS://Feeds.Example.COM:443/Show.xml?a=1#top ")).toBe("https://feeds.example.com/Show.xml?a=1");
  });
  it("refuses other schemes, user info and text that is not an address, with a plain sentence", () => {
    expect(() => normaliseFeedUrl("ftp://x.example/feed")).toThrow(/Only http and https/);
    expect(() => normaliseFeedUrl("https://me:pw@x.example/feed")).toThrow(/user name or password/);
    expect(() => normaliseFeedUrl("not a link")).toThrow(/not a web address/);
  });
});

describe("newestFirst", () => {
  it("sorts by date when every item has one, else keeps the feed order", () => {
    const a = { guid: "a", title: "", enclosureUrl: "", publishedAt: "2026-01-01T00:00:00.000Z", order: 0 };
    const b = { ...a, guid: "b", publishedAt: "2026-02-01T00:00:00.000Z", order: 1 };
    expect(newestFirst([a, b]).map((i) => i.guid)).toEqual(["b", "a"]);
    expect(newestFirst([a, { ...b, publishedAt: null }]).map((i) => i.guid)).toEqual(["a", "b"]);
  });
});
