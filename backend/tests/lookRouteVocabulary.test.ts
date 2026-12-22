// The look route's vocabulary option: household stays the default, `all` reaches the service so a door camera can see vehicles.
import { afterEach, expect, spyOn, test } from "bun:test";
import { lookService } from "@/look/look";
import { lookRoutes } from "@/routes/look";

const JPEG = new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const reply = { objects: [], scene: { light: "bright" as const, colours: [], tags: [] }, cost: { ms: 1, tier: "fast" as const }, expires_in_s: 90 };
let spy: ReturnType<typeof spyOn> | null = null;
afterEach(() => { spy?.mockRestore(); spy = null; });

function send(extra: Record<string, string> = {}) {
  const form = new FormData();
  form.append("image", new File([JPEG], "f.jpg", { type: "image/jpeg" }));
  form.append("source", "door");
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return lookRoutes.request("/images/looks", { method: "POST", body: form });
}

test("a look without vocabulary asks for the household list", async () => {
  spy = spyOn(lookService, "look").mockResolvedValue(reply as never);
  const res = await send();
  expect(res.status).toBe(200);
  expect(spy.mock.calls[0]![4]).toBe("household");
});

test("vocabulary=all reaches the service so cars and trucks can come back", async () => {
  spy = spyOn(lookService, "look").mockResolvedValue(reply as never);
  const res = await send({ vocabulary: "all" });
  expect(res.status).toBe(200);
  expect(spy.mock.calls[0]![4]).toBe("all");
});

test("an unknown vocabulary is refused before the service runs", async () => {
  spy = spyOn(lookService, "look").mockResolvedValue(reply as never);
  const res = await send({ vocabulary: "everything" });
  expect(res.status).toBe(400);
  expect(spy).not.toHaveBeenCalled();
});
