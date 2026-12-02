import { expect, test } from "bun:test";
import { runModesCli } from "@/lib/modesCli";

interface Seen { url: string; method: string; token: string | null; body: unknown }
function harness(reply: (seen: Seen) => { status: number; body: unknown }, token: string | null = "tok-1234567890abcdef") {
  const seen: Seen[] = []; const out: string[] = []; const err: string[] = [];
  const fetchFn = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const s: Seen = { url, method: init?.method ?? "GET", token: init?.headers?.["x-maipai-home-token"] ?? null, body: init?.body ? JSON.parse(init.body) : null };
    seen.push(s);
    const r = reply(s);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as unknown as Response;
  };
  const deps = { fetch: fetchFn as unknown as typeof fetch, token: () => token, base: "http://127.0.0.1:8770", now: () => 10_000_000, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  return { seen, out, err, deps };
}
const row = (feature: string, over: Record<string, unknown> = {}) => ({ feature, modes: ["normal", "max"], mode: "normal", target: "normal", state: "stable", held_by: "none", since: 0, grace_ms: 180000, releases_at: null, pinned: false, reason: null, max_available: feature === "chat" || feature === "coding", max_unavailable_reason: null, ...over });

test("list prints one line per feature with mode, holder and time to release", async () => {
  const h = harness(() => ({ status: 200, body: { modes: [row("chat", { mode: "max", held_by: "person_1", releases_at: 10_000_000 + 2 * 60_000 }), row("picture")] } }));
  expect(await runModesCli(["list"], h.deps)).toBe(0);
  expect(h.seen[0]!.url).toBe("http://127.0.0.1:8770/stack/v1/modes");
  expect(h.out.length).toBe(2);
  expect(h.out[0]).toContain("chat"); expect(h.out[0]).toContain("max"); expect(h.out[0]).toContain("person_1"); expect(h.out[0]).toContain("ends in 2 min");
  expect(h.out[1]).toContain("picture"); expect(h.out[1]).toContain("normal");
});

test("set sends Max as the operator, with pin and idle time when asked", async () => {
  const h = harness(() => ({ status: 200, body: row("chat", { mode: "max", held_by: "operator" }) }));
  expect(await runModesCli(["set", "chat", "max", "--pin", "--idle-minutes", "10"], h.deps)).toBe(0);
  const s = h.seen[0]!;
  expect(s.method).toBe("PUT"); expect(s.url).toBe("http://127.0.0.1:8770/stack/v1/modes/chat");
  expect(s.token).toBe("tok-1234567890abcdef");
  expect(s.body).toEqual({ level: "max", held_by: "operator", pinned: true, grace_ms: 600000 });
  expect(h.out.join("\n")).toContain("chat is now max");
});

test("release sends DELETE and says the feature is back to normal", async () => {
  const h = harness(() => ({ status: 200, body: row("coding") }));
  expect(await runModesCli(["release", "coding"], h.deps)).toBe(0);
  expect(h.seen[0]!.method).toBe("DELETE");
  expect(h.out.join("\n")).toContain("coding is back to normal");
});

test("a refusal prints the Stack's sentence and exits 1", async () => {
  const h = harness(() => ({ status: 409, body: { error: "No Max switch is built for this feature yet." } }));
  expect(await runModesCli(["set", "picture", "max"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("No Max switch is built for this feature yet.");
});

test("a missing token file says what to do and sends nothing", async () => {
  const h = harness(() => ({ status: 200, body: {} }), null);
  expect(await runModesCli(["list"], h.deps)).toBe(1);
  expect(h.seen.length).toBe(0);
  expect(h.err.join("\n")).toContain("keys/home-view-token");
});

test("a Stack that does not answer is reported in a sentence", async () => {
  const h = harness(() => ({ status: 200, body: {} }));
  h.deps.fetch = (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch;
  expect(await runModesCli(["list"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("The Stack did not answer");
});

test("unknown commands and bad arguments print usage and exit 2", async () => {
  const h = harness(() => ({ status: 200, body: {} }));
  expect(await runModesCli(["dance"], h.deps)).toBe(2);
  expect(await runModesCli(["set", "chat"], h.deps)).toBe(2);
  expect(await runModesCli(["set", "chat", "turbo"], h.deps)).toBe(2);
  expect(h.err.join("\n")).toContain("Usage:");
  expect(h.seen.length).toBe(0);
});
