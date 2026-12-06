import { describe, expect, test } from "bun:test";
import { splashFitChatWindowTokens } from "@/lib/splash";

// CHAT-FIT-WINDOW-01: the live failure of 2026-12-06 (a 22 GiB cap, the 35B chat model and its draft, a 131,072-token request; Splash allowed 57,329).
const GIB = 1_073_741_824;
const weights = 21_170_000_000;
const draft = 1_050_000_000;

describe("splashFitChatWindowTokens", () => {
  test("the live case asks for a window below what Splash allowed, not 131,072", () => {
    const fit = splashFitChatWindowTokens({ weightsBytes: weights, draftBytes: draft, capBytes: 22 * GIB, requestedTokens: 131_072 });
    expect(fit).not.toBeNull();
    expect(fit!).toBeLessThanOrEqual(57_329);
    expect(fit!).toBeGreaterThanOrEqual(32_768);
    expect(fit! % 1024).toBe(0);
  });
  test("plenty of memory leaves the request as it was", () => {
    expect(splashFitChatWindowTokens({ weightsBytes: weights, draftBytes: draft, capBytes: 40 * GIB, requestedTokens: 131_072 })).toBe(131_072);
  });
  test("a cap that cannot hold even the floor window says wait (null), never a launch Splash would refuse", () => {
    expect(splashFitChatWindowTokens({ weightsBytes: weights, draftBytes: draft, capBytes: 21 * GIB, requestedTokens: 131_072 })).toBeNull();
  });
  test("a request already below the floor is kept when it fits", () => {
    expect(splashFitChatWindowTokens({ weightsBytes: weights, draftBytes: draft, capBytes: 40 * GIB, requestedTokens: 16_384 })).toBe(16_384);
  });
});
