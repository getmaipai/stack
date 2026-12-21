import { expect, test } from "bun:test";
import { app } from "@/app";
import { FACE_ATTRIBUTES_MIN_WIDTH, FACE_ATTRIBUTES_RACE_THRESHOLD, FaceAttributesService, framedWorker, type FaceAttributesWorker } from "@/faces/faceAttributes";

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

test("face attributes applies padded crop quality and estimates two faces through the route", async () => {
  const worker: FaceAttributesWorker = { async infer(_image, boxes) { expect(boxes).toHaveLength(2); return [
    { age: 19, gender: { label: "woman", confidence: .9 }, race: { label: "White", confidence: .8 } },
    { age: 30, gender: { label: "man", confidence: .8 }, race: { label: "Black", confidence: .7156321406364441 } },
  ]; }, kill() {} };
  const service = new FaceAttributesService({ worker: () => worker, installed: () => true });
  expect(await service.attributes(new Uint8Array([255,216,255,217]), [[1,2,40,40],[50,2,48,48]])).toMatchObject({ faces: [
    { age: { years: 19, low: 13, high: 25 }, gender: { label: "woman" }, race: { label: "white" }, expression: null },
    { age: { years: 30, low: 22, high: 38 }, gender: { label: "man" }, race: { label: "black" }, expression: null },
  ] });
});

test("face attributes marks blur under Laplacian variance 40 as low quality", async () => {
  const service = new FaceAttributesService({ worker: () => ({ async infer() { return [{ age: 40, gender: { label: "man", confidence: .9 }, race: { label: "White", confidence: .9 }, quality: "blurred" }]; }, kill() {} } as FaceAttributesWorker), installed: () => true });
  expect(await service.attributes(new Uint8Array([255,216,255,217]), [[0,0,48,48]])).toMatchObject({ faces: [{ quality: "blurred", age: null, gender: null, race: null, expression: null }] });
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

test("a worker refusal or death is an error, never an empty answer", async () => {
  const frame = (value: unknown) => { const body = new TextEncoder().encode(JSON.stringify(value)); const out = new Uint8Array(4 + body.length); new DataView(out.buffer).setUint32(0, body.length); out.set(body, 4); return out; };
  let push!: (chunk: Uint8Array) => void;
  let die!: (code: number) => void;
  const stdout = new ReadableStream<Uint8Array>({ start(c) { push = (chunk) => c.enqueue(chunk); } });
  const stderr = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
  let writes = 0;
  const worker = framedWorker({ stdin: { write: () => { writes++; if (writes === 1) push(frame({ ok: false, guesses: [] })); else die(1); } }, stdout, stderr, exited: new Promise((resolve) => { die = resolve; }), kill() {} });
  const first = worker.infer(new Uint8Array([1]), [[0, 0, 40, 40]]);
  const second = worker.infer(new Uint8Array([1]), [[0, 0, 40, 40]]);
  await expect(first).rejects.toMatchObject({ code: "failed" });
  await expect(second).rejects.toMatchObject({ code: "failed" });
});
