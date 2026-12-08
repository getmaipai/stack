import { beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { configureFeatureModes, resetFeatureModesForTests } from "@/lib/featureModes";

let calls: string[];
beforeEach(() => {
  calls = [];
  resetFeatureModesForTests();
  configureFeatureModes({
    now: () => 5_000_000,
    switchers: { chat: { toMax: async () => { calls.push("chat:max"); }, toNormal: async () => { calls.push("chat:normal"); } } },
  });
});
const json = (body: unknown) => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("GET /stack/v1/modes lists the five features", async () => {
  const res = await app.request("/stack/v1/modes");
  expect(res.status).toBe(200);
  const body = await res.json() as { modes: Array<{ feature: string; mode: string }> };
  expect(body.modes.map((m) => m.feature)).toEqual(["chat", "coding", "pictures", "video", "image", "music"]);
});

test("GET one feature, and an unknown one is a 404 with a sentence", async () => {
  expect((await app.request("/stack/v1/modes/chat")).status).toBe(200);
  const res = await app.request("/stack/v1/modes/voice");
  expect(res.status).toBe(404);
  expect((await res.json() as { error: string }).error).toBe("Unknown feature. Use one of: chat, coding, pictures, video, image, music.");
});

test("PUT sets Max with who holds it, DELETE releases it", async () => {
  const put = await app.request("/stack/v1/modes/chat", json({ mode: "max", held_by: "person_1" }));
  expect(put.status).toBe(200);
  const row = await put.json() as { mode: string; held_by: string };
  expect(row.mode).toBe("max"); expect(row.held_by).toBe("person_1");
  const del = await app.request("/stack/v1/modes/chat", { method: "DELETE" });
  expect(del.status).toBe(200);
  expect((await del.json() as { mode: string }).mode).toBe("normal");
  expect(calls).toEqual(["chat:max", "chat:normal"]);
});

test("PUT Max on a feature with no switch is a 409 with the reason", async () => {
  const res = await app.request("/stack/v1/modes/pictures", json({ mode: "max", held_by: "operator" }));
  expect(res.status).toBe(409);
  expect((await res.json() as { error: string }).error).toBe("No Max switch is built for this feature yet.");
});

test("PUT with a bad mode or idle time is a 400", async () => {
  expect((await app.request("/stack/v1/modes/chat", json({ mode: "turbo", held_by: "x" }))).status).toBe(400);
  const res = await app.request("/stack/v1/modes/chat", json({ mode: "max", held_by: "x", grace_ms: 1000 }));
  expect(res.status).toBe(400);
  expect((await res.json() as { error: string }).error).toBe("The idle time must be between 1 minute and 8 hours.");
});

test("POST touch restarts the timer, and in_flight keeps the mode with no timer", async () => {
  await app.request("/stack/v1/modes/chat", json({ mode: "max", held_by: "person_1" }));
  const busy = await app.request("/stack/v1/modes/chat/touch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ in_flight: 1 }) });
  expect(busy.status).toBe(200);
  expect((await busy.json() as { releases_at: number | null }).releases_at).toBeNull();
  const done = await app.request("/stack/v1/modes/chat/touch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ in_flight: 0 }) });
  expect((await done.json() as { releases_at: number | null }).releases_at).toBe(5_000_000 + 3 * 60_000);
  expect((await app.request("/stack/v1/modes/voice/touch", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
  expect((await app.request("/stack/v1/modes/chat/touch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ in_flight: -1 }) })).status).toBe(400);
});

test("PUT takes a level, pins it, and a level the feature lacks is a 400 with a sentence", async () => {
  const res = await app.request("/stack/v1/modes/chat", json({ level: "standard", pinned: true, held_by: "operator" }));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ level: "standard", pinned: true, pin: { level: "standard", set_by: "operator" } });
  const noMax = await app.request("/stack/v1/modes/chat", json({ level: "max", held_by: "operator" }));
  expect(noMax.status).toBe(400);
  expect((await noMax.json() as { error: string }).error).toBe("Chat has no max level. Use one of: reduced, standard.");
  const bad = await app.request("/stack/v1/modes/music", json({ level: "boost", held_by: "operator" }));
  expect(bad.status).toBe(400);
  expect((await bad.json() as { error: string }).error).toBe("Music has no boost level. Use one of: standard.");
  expect((await app.request("/stack/v1/modes/chat", json({ held_by: "operator" }))).status).toBe(400);
});
