import { describe, expect, test } from "bun:test";
import { lookupSkips } from "@/youtube/skips";
describe("skip lookups", () => {
 test("does nothing by default and filters service responses to exact video id", async () => {
  let calls = 0; const urls: string[] = [];
  const send: any = async (_purpose: string, url: string) => { calls++; urls.push(url); return new Response(url.includes("branding") ? JSON.stringify({ other: { videoID: "other" }, fixture: { videoID: "fixture" } }) : JSON.stringify([{ videoID: "other" }, { videoID: "fixture" }]), { status: 200 }); };
  expect(await lookupSkips("fixture", { send })).toEqual({ segments: [], branding: null, dislikes: null }); expect(calls).toBe(0);
  const got = await lookupSkips("fixture", { sponsorblock: true, dearrow: true, dislikes: true, opaqueKey: "private-local-key", send });
  expect(got.segments).toEqual([{ videoID: "fixture" }]); expect(got.branding).toEqual({ videoID: "fixture" }); expect(urls.every((url) => !url.includes("private-local-key"))).toBe(true);
 });
 test("failed lookup is empty", async () => { const result = await lookupSkips("fixture", { sponsorblock: true, send: (async () => { throw new Error("refused"); }) as any }); expect(result.segments).toEqual([]); });
});
