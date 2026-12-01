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
});
