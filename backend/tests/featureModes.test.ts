import { beforeEach, expect, test } from "bun:test";
import {
  FEATURES, configureFeatureModes, getFeatureMode, listFeatureModes, releaseFeatureMode, restoreFeaturePins, setFeatureLevel, setFeatureMode,
  tickFeatureModes, touchFeatureMode, resetFeatureModesForTests,
} from "@/lib/featureModes";

let clock = 0;
let calls: string[];
let failNext: string | null;
let refusal: string | null;
let saved: Record<string, unknown>;

function setup() {
  clock = 1_000_000; calls = []; failNext = null; refusal = null; saved = {};
  resetFeatureModesForTests();
  configureFeatureModes({
    now: () => clock,
    reducers: { chat: { apply: async () => { calls.push("chat:reduced"); }, clear: async () => { calls.push("chat:full"); } } },
    checkPin: (_feature, level) => (level === "standard" || level === "reduced" ? null : refusal),
    store: { load: () => saved as never, save: (pins) => { saved = JSON.parse(JSON.stringify(pins)); } },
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
  expect([...FEATURES]).toEqual(["chat", "coding", "pictures", "video", "image", "music"]);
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
  const picture = getFeatureMode("pictures");
  expect(picture.modes).toEqual(["normal", "max"]);
  expect(picture.max_available).toBe(false);
  expect(picture.max_unavailable_reason).toBe("No Max switch is built for this feature yet.");
  await expect(setFeatureMode("pictures", "max", { held_by: "operator" })).rejects.toThrow("No Max switch is built for this feature yet.");
  expect(getFeatureMode("pictures").mode).toBe("normal");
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

test("a pinned Max has no timer and stays until released", async () => {
  await setFeatureMode("coding", "max", { held_by: "operator", pinned: true });
  const r = getFeatureMode("coding");
  expect(r.pinned).toBe(true); expect(r.pin).toMatchObject({ level: "max", set_by: "operator" }); expect(r.releases_at).toBeNull();
  clock += 24 * 60 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("coding").mode).toBe("max");
  await releaseFeatureMode("coding");
  expect(getFeatureMode("coding")).toMatchObject({ mode: "normal", pinned: false, pin: null, level: "standard" });
});

test("each feature offers only the levels something applies", () => {
  expect(getFeatureMode("chat").levels).toEqual(["reduced", "standard", "max"]);
  expect(getFeatureMode("coding").levels).toEqual(["standard", "max"]);
  for (const f of ["pictures", "video"] as const) expect(getFeatureMode(f).levels).toEqual(["standard", "boost"]);
  for (const f of ["image", "music"] as const) expect(getFeatureMode(f).levels).toEqual(["standard"]);
  expect(getFeatureMode("chat").enforced).toBe(true);
});

test("a level the feature does not offer is refused in plain words", async () => {
  await expect(setFeatureLevel("coding", "boost", { held_by: "operator" })).rejects.toThrow("Coding has no boost level. Use one of: standard, max.");
  await expect(setFeatureLevel("coding", "reduced", { held_by: "operator" })).rejects.toThrow("Coding has no reduced level. Use one of: standard, max.");
  await expect(setFeatureLevel("music", "boost", { held_by: "operator" })).rejects.toThrow("Music has no boost level. Use one of: standard.");
  expect(getFeatureMode("music").pinned).toBe(false);
});

test("pictures and video pin to Boost until released, and Boost is the level nobody asking gets", async () => {
  const r = await setFeatureLevel("pictures", "boost", { held_by: "person_1" });
  expect(r).toMatchObject({ level: "boost", pinned: true, pin: { level: "boost", set_by: "person_1" }, mode: "normal", enforced: true, enforced_note: null });
  clock += 72 * 60 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("pictures").level).toBe("boost");
  expect(getFeatureMode("video").level).toBe("standard");
  await releaseFeatureMode("pictures");
  expect(getFeatureMode("pictures")).toMatchObject({ level: "standard", pinned: false });
});

test("a pinned Max is replaced by Standard held, keeping one pin", async () => {
  await setFeatureLevel("chat", "max", { held_by: "operator", pinned: true });
  const r = await setFeatureLevel("chat", "standard", { held_by: "operator", pinned: true });
  expect(calls).toContain("chat:normal");
  expect(r).toMatchObject({ mode: "normal", level: "standard", pin: { level: "standard" } });
});

test("Standard clears a pin unless asked to hold it", async () => {
  await setFeatureLevel("chat", "max", { held_by: "operator", pinned: true });
  expect(await setFeatureLevel("chat", "standard", { held_by: "operator" })).toMatchObject({ pinned: false, level: "standard" });
  expect(await setFeatureLevel("pictures", "standard", { held_by: "operator", pinned: true })).toMatchObject({ pinned: true, level: "standard" });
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
  expect(() => getFeatureMode("voice" as never)).toThrow("Unknown feature. Use one of: chat, coding, pictures, video, image, music.");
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
  expect(getFeatureMode("pictures").mode).toBe("normal");
});

test("chat pins to Reduced until released, and release puts it back", async () => {
  const r = await setFeatureLevel("chat", "reduced", { held_by: "operator" });
  expect(r).toMatchObject({ level: "reduced", pinned: true, pin: { level: "reduced" }, mode: "normal", enforced: true });
  expect(calls).toEqual(["chat:reduced"]);
  clock += 72 * 60 * 60_000;
  await tickFeatureModes();
  expect(getFeatureMode("chat").level).toBe("reduced");
  await releaseFeatureMode("chat");
  expect(calls).toEqual(["chat:reduced", "chat:full"]);
  expect(getFeatureMode("chat")).toMatchObject({ level: "standard", pinned: false });
});

test("moving a Reduced pin to Max puts chat back first, and back to Standard clears it", async () => {
  await setFeatureLevel("chat", "reduced", { held_by: "operator" });
  await setFeatureLevel("chat", "max", { held_by: "operator", pinned: true });
  expect(calls).toEqual(["chat:reduced", "chat:full", "chat:max"]);
  expect(getFeatureMode("chat")).toMatchObject({ level: "max", pin: { level: "max" } });
});

test("a pin the automation refuses is not saved, and nothing is applied", async () => {
  refusal = "Coding is pinned to Max and holds the machine, so Chat cannot also be pinned to Max. Release Coding first.";
  await expect(setFeatureLevel("chat", "max", { held_by: "operator", pinned: true })).rejects.toThrow(refusal);
  await expect(setFeatureLevel("pictures", "boost", { held_by: "operator" })).rejects.toThrow(refusal);
  expect(calls).toEqual([]);
  expect(getFeatureMode("chat")).toMatchObject({ pinned: false, level: "standard" });
  // Standard is never checked: it only frees room.
  expect((await setFeatureLevel("chat", "standard", { held_by: "operator", pinned: true })).pinned).toBe(true);
});

test("an automatic Max (no pin) is not asked of the pin check", async () => {
  refusal = "no";
  await setFeatureMode("chat", "max", { held_by: "person_1" });
  expect(getFeatureMode("chat").mode).toBe("max");
});

test("pins are saved on every change and put back at boot", async () => {
  await setFeatureLevel("pictures", "boost", { held_by: "operator" });
  await setFeatureLevel("chat", "reduced", { held_by: "operator" });
  expect(Object.keys(saved).sort()).toEqual(["chat", "pictures"]);
  const keep = JSON.parse(JSON.stringify(saved));
  setup(); saved = keep; calls = [];
  await restoreFeaturePins();
  expect(getFeatureMode("pictures")).toMatchObject({ level: "boost", pinned: true });
  expect(getFeatureMode("chat")).toMatchObject({ level: "reduced", pinned: true });
  expect(calls).toEqual(["chat:reduced"]);
  await releaseFeatureMode("pictures");
  expect(Object.keys(saved)).toEqual(["chat"]);
});

test("a pin that cannot be re-applied at boot stays on the record with the reason", async () => {
  await setFeatureLevel("chat", "reduced", { held_by: "operator" });
  const keep = JSON.parse(JSON.stringify(saved));
  setup(); saved = keep;
  configureFeatureModes({ now: () => clock, switchers: {}, reducers: { chat: { apply: async () => { throw new Error("Chat could not change its size just now. Try again in a moment."); }, clear: async () => {} } }, store: { load: () => saved as never, save: () => {} } });
  await restoreFeaturePins();
  expect(getFeatureMode("chat")).toMatchObject({ level: "reduced", pinned: true, state: "failed", reason: "Chat could not change its size just now. Try again in a moment." });
});
