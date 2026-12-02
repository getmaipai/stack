import { beforeEach, expect, test } from "bun:test";
import {
  FEATURES, configureFeatureModes, getFeatureMode, listFeatureModes, releaseFeatureMode, setFeatureMode,
  tickFeatureModes, touchFeatureMode, resetFeatureModesForTests,
} from "@/lib/featureModes";

let clock = 0;
let calls: string[];
let failNext: string | null;

function setup() {
  clock = 1_000_000; calls = []; failNext = null;
  resetFeatureModesForTests();
  configureFeatureModes({
    now: () => clock,
    // Only chat and coding have a real Max switch today (the coding-mode swap); the others do not.
    switchers: {
      chat: { toMax: async () => { calls.push("chat:max"); if (failNext) { const m = failNext; failNext = null; throw new Error(m); } }, toNormal: async () => { calls.push("chat:normal"); } },
      coding: { toMax: async () => { calls.push("coding:max"); }, toNormal: async () => { calls.push("coding:normal"); } },
    },
  });
}
beforeEach(setup);

test("lists every feature, all in normal, with their modes and idle times", () => {
  const rows = listFeatureModes();
  expect(rows.map((r) => r.feature)).toEqual([...FEATURES]);
  expect([...FEATURES]).toEqual(["chat", "coding", "picture", "image", "music"]);
  for (const row of rows) {
    expect(row.mode).toBe("normal"); expect(row.target).toBe("normal"); expect(row.state).toBe("stable");
    expect(row.held_by).toBe("none"); expect(row.releases_at).toBeNull(); expect(row.pinned).toBe(false); expect(row.reason).toBeNull();
  }
  expect(getFeatureMode("chat").grace_ms).toBe(3 * 60_000);
  expect(getFeatureMode("coding").grace_ms).toBe(10 * 60_000);
});

test("a feature with a switch goes to Max, records who asked and when it will end", async () => {
  const row = await setFeatureMode("chat", "max", { held_by: "person_1" });
  expect(calls).toEqual(["chat:max"]);
  expect(row.mode).toBe("max"); expect(row.target).toBe("max"); expect(row.state).toBe("stable");
  expect(row.held_by).toBe("person_1"); expect(row.since).toBe(clock);
  expect(row.releases_at).toBe(clock + 3 * 60_000);
});

test("a feature with no Max switch says so plainly and does not change", async () => {
  const picture = getFeatureMode("picture");
  expect(picture.modes).toEqual(["normal", "max"]);
  expect(picture.max_available).toBe(false);
  expect(picture.max_unavailable_reason).toBe("No Max switch is built for this feature yet.");
  await expect(setFeatureMode("picture", "max", { held_by: "operator" })).rejects.toThrow("No Max switch is built for this feature yet.");
  expect(getFeatureMode("picture").mode).toBe("normal");
});

test("a failed switch leaves the feature in normal and keeps the reason", async () => {
  failNext = "The big model did not answer.";
  await expect(setFeatureMode("chat", "max", { held_by: "person_1" })).rejects.toThrow("The big model did not answer.");
  const row = getFeatureMode("chat");
  expect(row.mode).toBe("normal"); expect(row.state).toBe("failed"); expect(row.reason).toBe("The big model did not answer.");
  expect(row.held_by).toBe("none");
  // A later good request clears the failure.
  const again = await setFeatureMode("chat", "max", { held_by: "person_1" });
  expect(again.state).toBe("stable"); expect(again.reason).toBeNull();
});

test("the idle timer returns the feature to normal after its grace, and activity restarts it", async () => {
  await setFeatureMode("chat", "max", { held_by: "person_1" });
  clock += 2 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("chat").mode).toBe("max");
  touchFeatureMode("chat");
  expect(getFeatureMode("chat").releases_at).toBe(clock + 3 * 60_000);
  clock += 3 * 60_000 - 1;
  await tickFeatureModes();
  expect(getFeatureMode("chat").mode).toBe("max");
  clock += 1;
  await tickFeatureModes();
  const row = getFeatureMode("chat");
  expect(row.mode).toBe("normal"); expect(row.held_by).toBe("none"); expect(row.releases_at).toBeNull();
  expect(calls).toEqual(["chat:max", "chat:normal"]);
});

test("a request in flight keeps the mode; the timer starts when it ends", async () => {
  await setFeatureMode("chat", "max", { held_by: "person_1" });
  touchFeatureMode("chat", { inFlight: 1 });
  expect(getFeatureMode("chat").releases_at).toBeNull();
  clock += 60 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("chat").mode).toBe("max");
  touchFeatureMode("chat", { inFlight: 0 });
  expect(getFeatureMode("chat").releases_at).toBe(clock + 3 * 60_000);
});

test("a pinned feature outlives its grace and ends after the pin cap of quiet (4 hours)", async () => {
  await setFeatureMode("coding", "max", { held_by: "operator", pinned: true });
  expect(getFeatureMode("coding").pinned).toBe(true);
  clock += 3 * 60 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("coding").mode).toBe("max");
  clock += 60 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("coding").mode).toBe("normal");
  expect(getFeatureMode("coding").pinned).toBe(false);
});

test("a manual release wins at once, whoever holds it, and is safe to repeat", async () => {
  await setFeatureMode("coding", "max", { held_by: "person_2" });
  const row = await releaseFeatureMode("coding");
  expect(row.mode).toBe("normal"); expect(row.held_by).toBe("none");
  expect(calls).toEqual(["coding:max", "coding:normal"]);
  const again = await releaseFeatureMode("coding");
  expect(again.mode).toBe("normal");
  expect(calls).toEqual(["coding:max", "coding:normal"]);
});

test("grace_ms can be set per feature, within one minute to eight hours", async () => {
  const row = await setFeatureMode("chat", "max", { held_by: "operator", grace_ms: 10 * 60_000 });
  expect(row.grace_ms).toBe(10 * 60_000);
  expect(row.releases_at).toBe(clock + 10 * 60_000);
  await expect(setFeatureMode("chat", "max", { held_by: "operator", grace_ms: 1_000 })).rejects.toThrow("The idle time must be between 1 minute and 8 hours.");
});

test("chat and coding share the one coding-mode swap: Max on one is Max on the other, so only one row may hold it", async () => {
  await setFeatureMode("chat", "max", { held_by: "person_1" });
  await expect(setFeatureMode("coding", "max", { held_by: "person_2" })).rejects.toThrow("Chat already holds Max. Release it first.");
  await releaseFeatureMode("chat");
  const row = await setFeatureMode("coding", "max", { held_by: "person_2" });
  expect(row.mode).toBe("max");
});

test("an unknown feature is refused with the list of features", () => {
  expect(() => getFeatureMode("video" as never)).toThrow("Unknown feature. Use one of: chat, coding, picture, image, music.");
});

test("a Max the engine no longer has is cleared from the record (the engine's real mode wins)", async () => {
  let real: "normal" | "max" = "normal";
  configureFeatureModes({ now: () => clock, realMode: () => real, switchers: { chat: { toMax: async () => { calls.push("chat:max"); real = "max"; }, toNormal: async () => { calls.push("chat:normal"); real = "normal"; } }, coding: { toMax: async () => {}, toNormal: async () => {} } } });
  await setFeatureMode("chat", "max", { held_by: "person_1", pinned: true });
  expect(getFeatureMode("chat").mode).toBe("max");
  real = "normal"; // something outside the record put the engine back
  const row = getFeatureMode("chat");
  expect(row.mode).toBe("normal"); expect(row.held_by).toBe("none"); expect(row.pinned).toBe(false); expect(row.releases_at).toBeNull();
  expect(calls).toEqual(["chat:max"]);
});

test("a Max the record did not start shows up, held by unknown, on the first row that shares the swap, and still ends by the timer", async () => {
  let real: "normal" | "max" = "max";
  configureFeatureModes({ now: () => clock, realMode: () => real, switchers: { chat: { toMax: async () => {}, toNormal: async () => { calls.push("chat:normal"); real = "normal"; } }, coding: { toMax: async () => {}, toNormal: async () => { calls.push("coding:normal"); real = "normal"; } } } });
  const chat = getFeatureMode("chat");
  expect(chat.mode).toBe("max"); expect(chat.held_by).toBe("unknown"); expect(chat.releases_at).toBe(clock + 3 * 60_000);
  expect(getFeatureMode("coding").mode).toBe("normal");
  clock += 3 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("chat").mode).toBe("normal");
  expect(calls).toEqual(["chat:normal"]);
});

test("features with no switch ignore the engine's real mode", () => {
  configureFeatureModes({ now: () => clock, realMode: () => "max", switchers: {} });
  expect(getFeatureMode("picture").mode).toBe("normal");
});
