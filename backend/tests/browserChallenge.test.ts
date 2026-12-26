import { describe, expect, test } from "bun:test";
import { detectChallenge, type ChallengeProbe } from "@/lib/browserChallenge";

function probe(overrides: Partial<ChallengeProbe> = {}): ChallengeProbe {
  return { frameUrls: () => [], hasSelector: async () => false, title: async () => "Example", innerText: async () => "A normal page", ...overrides };
}

describe("browser challenge detector", () => {
  test.each([
    ["recaptcha", probe({ frameUrls: () => ["https://www.google.com/recaptcha/api2/anchor"] })],
    ["hcaptcha", probe({ frameUrls: () => ["https://newassets.hcaptcha.com/captcha/v1"] })],
    ["turnstile", probe({ hasSelector: async (selector) => selector === ".cf-turnstile" })],
    ["human-check-interstitial", probe({ title: async () => "Just a moment..." })],
  ])("detects %s without a browser", async (kind, page) => expect(await detectChallenge(page)).toEqual({ kind }));
  test("ignores an ordinary page", async () => expect(await detectChallenge(probe())).toBeNull());
  test("a broken probe is treated as no challenge", async () => expect(await detectChallenge(probe({ innerText: async () => { throw new Error("closed"); } }))).toBeNull());
  test("probe win clears the timer", async () => {
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout, made: unknown[] = [], cleared: unknown[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => { const id = realSet(fn, ms); made.push(id); return id; }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: never) => { cleared.push(id); return realClear(id); }) as typeof clearTimeout;
    try { expect(await detectChallenge(probe())).toBeNull(); } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
    expect(made.length).toBeGreaterThan(0);
    for (const id of made) expect(cleared).toContain(id);
  });
});
