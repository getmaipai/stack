import { describe, expect, test } from "bun:test";
import { idleSessions, isSupersededNavigation } from "@/lib/browserHub";
import { chromiumArgs } from "@/lib/browserMachine";

describe("hosted browser: a replaced navigation is not an error", () => {
  test("an aborted or superseded navigation is quiet; a real failure is not", () => {
    expect(isSupersededNavigation("net::ERR_ABORTED at https://google.com/")).toBe(true);
    expect(isSupersededNavigation("Navigating frame was detached")).toBe(true);
    expect(isSupersededNavigation("net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/")).toBe(false);
    expect(isSupersededNavigation("Navigation timeout of 30000 ms exceeded")).toBe(false);
  });
  test("Chromium does not announce itself as automation", () => {
    expect(chromiumArgs({ proxy: "10.0.0.1:3128" })).toContain("--disable-blink-features=AutomationControlled");
  });
  test("a session nobody used for the idle time is picked to close", () => {
    const used = new Map([["old", 1_000], ["fresh", 590_000]]);
    expect(idleSessions(used, 600_000, 300_000)).toEqual(["old"]);
  });
});
