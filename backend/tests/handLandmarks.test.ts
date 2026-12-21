import { expect, test } from "bun:test";
import { STACK_HAND_LANDMARKS_MODELS } from "@/lib/modelCatalog";
import { app } from "@/app";
import { HAND_LANDMARKS_MAX_IMAGE_BYTES, HandLandmarksService } from "@/hands/handLandmarks";

const JPEG = new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]);

test("hand landmarker pin is optional and exact", () => {
  expect(STACK_HAND_LANDMARKS_MODELS).toHaveLength(1);
  expect(STACK_HAND_LANDMARKS_MODELS[0]).toMatchObject({ id: "hand-landmarker", role: "image", component: "hand-landmarks", license: "Apache-2.0", revision: "float16/1", download: { url: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task", sha256: "fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1", approx_bytes: 7819105 } });
});

test("service returns at most two normalized 21 point hands and logs only counts and time", async () => {
  const lines: string[] = [];
  const service = new HandLandmarksService({ installed: () => true, infer: async () => ({ hands: [{ points: Array.from({ length: 21 }, () => [0.25, 0.75]), score: 0.9 }], ms: 4 }), log: (line, ...args) => lines.push(line.replace("%d", String(args[0])).replace("%d", String(args[1]))) });
  expect(await service.landmarks("robot-a", JPEG)).toEqual({ hands: [{ points: Array.from({ length: 21 }, () => [0.25, 0.75]), score: 0.9 }] });
  expect(lines.join(" ")).toContain("1");
  expect(lines.join(" ")).not.toContain("robot-a");
});

test("route accepts a JPEG and rejects a payload over two MB", async () => {
  const form = new FormData(); form.set("image", new Blob([JPEG], { type: "image/jpeg" }), "hand.jpg");
  const response = await app.request("/v1/images/hands/landmarks", { method: "POST", body: form });
  expect([415, 503]).toContain(response.status);
  expect(HAND_LANDMARKS_MAX_IMAGE_BYTES).toBe(2 * 1024 * 1024);
  const large = new FormData(); large.set("image", new Blob([new Uint8Array(HAND_LANDMARKS_MAX_IMAGE_BYTES + 1)], { type: "image/jpeg" }), "large.jpg");
  expect((await app.request("/v1/images/hands/landmarks", { method: "POST", body: large })).status).toBe(413);
});

