import { afterEach, expect, test } from "bun:test";
import { BGUTIL_POT_PINS, bgutilPotPinFor, MEDIA_COMPONENTS } from "@/media/pins";
import { YouTubeTokenProvider, type TokenProcess } from "@/youtube/tokenProvider";
import { __setYouTubeTokenProviderFactoryForTests } from "@/youtube/stackReader";
import { resetServiceWallForTests } from "@/egress/serviceWall/wall";

afterEach(() => { __setYouTubeTokenProviderFactoryForTests(null); resetServiceWallForTests(); });

test("provider pin covers four GitHub platform binaries with sha256", () => {
  expect(BGUTIL_POT_PINS).toHaveLength(4);
  for (const pin of BGUTIL_POT_PINS) { expect(pin.archive.url).toMatch(/^https:\/\/github\.com\/jim60105\/bgutil-ytdlp-pot-provider-rs\/releases\/download\/v0\.8\.1\//); expect(pin.archive.sha256).toMatch(/^[a-f0-9]{64}$/); }
  expect(bgutilPotPinFor("darwin", "arm64")).not.toBeNull();
  expect(MEDIA_COMPONENTS.find((entry) => entry.name === "bgutil token provider")?.licence).toBe("GPL-3.0");
});

test("provider supports mint and stops cleanly with an injected process", async () => {
  let environment: Record<string, string> | undefined;
  const proc: TokenProcess = { alive: () => true, stop: async () => {}, mint: async (id) => `token:${id}` };
  const provider = new YouTubeTokenProvider(async (env) => { environment = env; return proc; }, "route", "exit", Date.now, { start: async () => {}, issue: () => ({ proxyUrl: "http://relay.fixture", revoke: () => {}, refusal: () => null }) as any });
  expect(await provider.mint("abcdefghijk")).toBe("token:abcdefghijk");
  expect(environment?.HTTPS_PROXY).toContain("http");
  await provider.stop();
});

test("provider bounds its token cache", async () => {
  const provider = new YouTubeTokenProvider(async () => ({ alive: () => true, stop: async () => {}, mint: async (id) => id }), "route", "exit", Date.now, { start: async () => {}, issue: () => ({ proxyUrl: "http://relay.fixture", revoke: () => {}, refusal: () => null }) as any });
  for (let i = 0; i < 300; i++) await provider.mint(String(i));
  expect((provider as any).cache.size).toBeLessThanOrEqual(256);
  await provider.stop();
});
