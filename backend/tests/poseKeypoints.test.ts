// PERCEPT-16: body keypoints for one picture. Fixtures: a CC0 photo (rawpixel) standing, and the same photo turned on its side as the lying case.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bodyKeypoints, postureOf, type Keypoints } from "@/pose/poseKeypoints";
import { poseRoutes } from "@/routes/pose";

const picture = (name: string) => new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", name)));
const real = process.platform === "darwin" ? test : test.skip;
const at = (x: number, y: number) => ({ x, y, confidence: 0.9 });
const body = (top: [number, number], bottom: [number, number]): Keypoints => ({ left_shoulder: at(...top), right_shoulder: at(...top), left_hip: at(...bottom), right_hip: at(...bottom) });

test("posture comes from the torso: upright, lying, or unknown", () => {
  expect(postureOf(body([0.5, 0.2], [0.5, 0.6]))).toBe("upright");
  expect(postureOf(body([0.2, 0.5], [0.6, 0.55]))).toBe("lying");
  expect(postureOf({})).toBe("unknown");
  expect(postureOf({ left_shoulder: { x: 0.5, y: 0.2, confidence: 0.05 }, left_hip: at(0.5, 0.6) })).toBe("unknown");
});

real("a standing picture and a lying picture differ in posture", async () => {
  const standing = await bodyKeypoints(picture("pose-standing.jpg"));
  const lying = await bodyKeypoints(picture("pose-lying.jpg"));
  expect(standing.people.length).toBeGreaterThan(0);
  expect(standing.people[0]!.posture).toBe("upright");
  expect(lying.people[0]?.posture).toBe("lying");
}, 120_000);

test("an empty picture is refused with what to do", async () => {
  await expect(bodyKeypoints(new Uint8Array(0))).rejects.toThrow(/Send/);
});

test("the route refuses what is not a JPEG with what to send", async () => {
  const form = new FormData();
  form.set("image", new File([new TextEncoder().encode("hello")], "a.jpg", { type: "image/jpeg" }));
  const answer = await poseRoutes.request("/images/body/keypoints", { method: "POST", body: form });
  expect(answer.status).toBe(415);
  expect(((await answer.json()) as { error: string }).error).toContain("JPEG");
});
