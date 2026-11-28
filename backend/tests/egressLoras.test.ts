import { createServer } from "node:net";
import { afterEach, expect, test } from "bun:test";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { browseSource, __resetSourceLimitForTests } from "@/lib/media/loraSources";

afterEach(() => { db.delete(egressRules).run(); db.delete(egressRoutes).run(); __resetEgressForTests(); __resetSourceLimitForTests(); });
test("LoRA browse follows its configured proxy, and direct mode uses global fetch", async () => {
  let hits = 0;
  // The sites are https, so the proxy sees a CONNECT request: answer it with a refusal and count it.
  const proxy = createServer((sock) => { hits++; sock.once("data", () => sock.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n")); });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyPort = (proxy.address() as { port: number }).port;
  try {
    const route = createRoute({ name: "test-proxy", url: `http://127.0.0.1:${proxyPort}` });
    putRule({ match: { kind: "purpose", purpose: "lora.browse" }, route: route.id, strict: false });
    await browseSource("huggingface", "cat").catch(() => []);
    expect(hits).toBeGreaterThanOrEqual(1);
    db.delete(egressRules).run();
    __resetSourceLimitForTests();
    const original = globalThis.fetch;
    let direct = 0;
    globalThis.fetch = (async () => { direct++; return Response.json([]); }) as unknown as typeof fetch;
    try { await browseSource("huggingface", "dog"); } finally { globalThis.fetch = original; }
    expect(direct).toBe(1);
  } finally { proxy.close(); }
});
