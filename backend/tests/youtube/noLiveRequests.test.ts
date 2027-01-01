import { expect, test } from "bun:test";
import { classifyHost } from "@/egress/serviceWall/hosts";
import { liveGuardOriginalFetchCalls, LiveServiceRequestError } from "../liveGuard";
import { findLiveCalls } from "../../../scripts/lint-no-live-hosts";

test("the preload guard refuses a covered URL before fetch runs", async () => {
  const origin = "https://" + "www.youtube.com";
  const before = liveGuardOriginalFetchCalls();
  expect(() => fetch(origin)).toThrow(LiveServiceRequestError);
  expect(liveGuardOriginalFetchCalls()).toBe(before);
});

test("live-call lint rejects a composed URL and permits pure host classification", () => {
  const host = "youtube" + ".com";
  expect(findLiveCalls("fixture.ts", `fetch("https://${host}/watch")`)).toHaveLength(1);
  expect(findLiveCalls("fixture.ts", `classifyHost("${host}")`)).toHaveLength(0);
  expect(classifyHost(host)?.group).toBe("youtube");
});
