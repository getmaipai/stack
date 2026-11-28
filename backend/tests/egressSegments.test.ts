import { afterEach, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { fetchSegmentBytesForTests, resetSegmentNetworkForTests, setSegmentNetworkForTests } from "@/segments/service/service";

afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); resetSegmentNetworkForTests(); });
test("segments routes media bytes, while a direct override keeps the pinned path", async () => {
  let hits = 0, pinned = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { hits++; return new Response("proxy-bytes", { headers: { "content-type": "audio/mpeg" } }); } });
  try {
    const route = createRoute({ name: "segment-proxy", url: `http://127.0.0.1:${proxy.port}` });
    putRule({ match: { kind: "purpose", purpose: "media.segments" }, route: route.id, strict: false });
    expect(new TextDecoder().decode(await fetchSegmentBytesForTests("http://example.com/a.mp3"))).toBe("proxy-bytes");
    expect(hits).toBe(1);
    setSegmentNetworkForTests({ resolve: async () => [{ address: "8.8.8.8", family: 4 }], request: async () => { pinned++; return { status: 200, headers: new Headers({ "content-type": "audio/mpeg" }), body: new Response("pinned").body }; } });
    expect(new TextDecoder().decode(await fetchSegmentBytesForTests("http://example.com/a.mp3", "MaiPai-Stack/1", new AbortController().signal, false, { egress: "direct" }))).toBe("pinned");
    expect(pinned).toBe(1); expect(hits).toBe(1);
  } finally { proxy.stop(true); }
});
