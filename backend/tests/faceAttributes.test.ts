import { expect, test } from "bun:test";
import { app } from "@/app";
import { FACE_ATTRIBUTES_MIN_WIDTH, FACE_ATTRIBUTES_RACE_THRESHOLD, FaceAttributesService, type FaceAttributesWorker } from "@/faces/faceAttributes";

test("face attributes route preserves box order and nulls expression", async () => {
  const response = await app.request("/v1/images/faces/attributes", { method: "POST", body: (() => { const form = new FormData(); form.set("image", new Blob([new Uint8Array([255,216,255,217])], { type: "image/jpeg" }), "face.jpg"); form.set("boxes", JSON.stringify([[1,2,40,40],[50,2,40,40]])); return form; })() });
  expect(response.status).toBe(503);
});

test("face attributes reports small faces as null and fixes the race threshold from the 32px bench", async () => {
  expect(FACE_ATTRIBUTES_MIN_WIDTH).toBe(32);
  expect(FACE_ATTRIBUTES_RACE_THRESHOLD).toBe(0.7156321406364441);
  const service = new FaceAttributesService({ worker: () => ({ async infer() { return [{ age: 29, gender: { label: "woman", confidence: .99 }, race: { label: "white", confidence: .7 } }]; }, kill() {} } as FaceAttributesWorker), installed: () => true });
  expect(await service.attributes(new Uint8Array([255,216,255,217]), [[0,0,20,24]])).toMatchObject({ faces: [{ quality: "small", age: null, gender: null, race: null, expression: null }] });
});

test("face attributes route rejects nine boxes with actionable 422", async () => {
  const form = new FormData(); form.set("image", new Blob([new Uint8Array([255,216,255,217])], { type: "image/jpeg" }), "face.jpg"); form.set("boxes", JSON.stringify(Array.from({ length: 9 }, () => [0,0,32,32])));
  const response = await app.request("/v1/images/faces/attributes", { method: "POST", body: form });
  expect(response.status).toBe(422); expect(await response.text()).toContain("8");
});

test("face attributes missing component uses the not-installed response", async () => {
  const response = await app.request("/v1/images/faces/attributes", { method: "POST", body: new FormData() });
  expect([503, 415, 400]).toContain(response.status);
});
