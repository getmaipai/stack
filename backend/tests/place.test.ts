import { afterEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dataDir } from "@/lib/paths";
import { PLACE_MAX_IMAGE_BYTES, PLACE_RATE_PER_MINUTE, PlaceError, PlaceService, type PlaceDeps, type PlaceWorker, type PlaceWorkerReply } from "@/place/place";
import { PLACE_MODEL_ID } from "@/imagetools/imageTools";
import { STACK_IMAGE_TOOL_MODELS } from "@/lib/modelCatalog";

const JPEG = new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const goodReply = (): PlaceWorkerReply => ({ ok: true, vector_b64: "AAAAAA==", dims: 1536, ms: 210 });

let now = 1_000_000;
let released = 0;
let spawned = 0;
afterEach(() => { now = 1_000_000; released = 0; spawned = 0; });

function build(over: Partial<PlaceDeps> = {}, reply: () => PlaceWorkerReply = goodReply) {
  const sent: { model: string; jpeg: Uint8Array; options: unknown }[] = [];
  const deps: PlaceDeps = {
    supported: () => true,
    ensureEnvironment: async () => {},
    modelPath: () => "/verified/dinov2.onnx",
    hold: async () => ({ release: () => { released += 1; } }),
    spawn: async (): Promise<PlaceWorker> => {
      spawned += 1;
      let end!: (code: number) => void;
      const exited = new Promise<number>((done) => { end = done; });
      return { exited, kill: () => end(143), request: async (model, jpeg, options) => { sent.push({ model, jpeg, options }); return reply(); } };
    },
    now: () => now,
    log: () => {},
    ...over,
  };
  return { service: new PlaceService(deps), sent };
}

const refusal = async (run: () => Promise<unknown>): Promise<PlaceError> => {
  try { await run(); } catch (error) { return error as PlaceError; }
  throw new Error("expected a refusal");
};

test("a fingerprint sends the picture and its options to the worker, answers the vector and leaves nothing on disk", async () => {
  const { service, sent } = build();
  const before = readdirSync(dataDir, { recursive: true }).map(String).sort();
  const result = await service.fingerprint("robot-a", JPEG, { box: [0.1, 0.2, 0.5, 0.6], masks: [[0, 0, 0.2, 0.2]] });
  expect(sent[0]!.jpeg).toEqual(JPEG);
  expect(sent[0]!.model).toBe("/verified/dinov2.onnx");
  expect(sent[0]!.options).toEqual({ box: [0.1, 0.2, 0.5, 0.6], masks: [[0, 0, 0.2, 0.2]] });
  expect(result).toEqual({ vector_b64: "AAAAAA==", dims: 1536, model: PLACE_MODEL_ID, cost: { ms: 210 } });
  expect(readdirSync(dataDir, { recursive: true }).map(String).sort()).toEqual(before);
  service.stop();
  expect(released).toBe(1);
});

test("one worker serves a whole survey of pictures", async () => {
  const { service } = build();
  for (let i = 0; i < 7; i += 1) await service.fingerprint("robot-a", JPEG);
  expect(spawned).toBe(1);
  service.stop();
});

test("a picture over the size limit or not a complete JPEG is refused before any worker starts", async () => {
  const { service } = build();
  const big = await refusal(() => service.fingerprint("robot-a", new Uint8Array(PLACE_MAX_IMAGE_BYTES + 1)));
  expect([big.code, big.status]).toEqual(["too_large", 413]);
  const bad = await refusal(() => service.fingerprint("robot-a", new Uint8Array([1, 2, 3, 4, 5])));
  expect([bad.code, bad.status]).toEqual(["not_jpeg", 415]);
  expect(spawned).toBe(0);
});

test("one source gets a per minute limit and another source is not affected", async () => {
  const { service } = build();
  for (let i = 0; i < PLACE_RATE_PER_MINUTE; i += 1) await service.fingerprint("robot-a", JPEG);
  const slow = await refusal(() => service.fingerprint("robot-a", JPEG));
  expect([slow.code, slow.status]).toEqual(["too_fast", 429]);
  await service.fingerprint("robot-b", JPEG);
  now += 61_000;
  await service.fingerprint("robot-a", JPEG);
  service.stop();
});

test("a bad box or too many masks is refused in words, and the worker is never asked", async () => {
  const { service, sent } = build();
  for (const options of [{ box: [0.5, 0.2, 0.1, 0.6] }, { box: [0, 0, 2, 1] }, { masks: [[0.1, 0.1, 0.1, 0.5]] }, { masks: Array.from({ length: 17 }, () => [0, 0, 0.1, 0.1]) }]) {
    const error = await refusal(() => service.fingerprint("robot-a", JPEG, options));
    expect([error.code, error.status]).toEqual(["bad_box", 422]);
    expect(error.message).toContain("fractions of the picture");
  }
  expect(sent.length).toBe(0);
});

test("a missing model says to install Look, and a refused memory hold says what to do", async () => {
  const missing = await refusal(() => build({ modelPath: () => null }).service.fingerprint("robot-a", JPEG));
  expect([missing.code, missing.status]).toEqual(["model_missing", 503]);
  expect(missing.message).toContain("Look");
  const tight = await refusal(() => build({ hold: async () => "only 1 GB is free" }).service.fingerprint("robot-a", JPEG));
  expect([tight.code, tight.status]).toEqual(["no_memory", 503]);
  expect(tight.message).toContain("only 1 GB is free");
  const old = await refusal(() => build({ supported: () => false }).service.fingerprint("robot-a", JPEG));
  expect([old.code, old.status]).toEqual(["unsupported", 503]);
});

test("a worker refusal becomes the matching error", async () => {
  for (const [code, status] of [["bad_box", 422], ["not_jpeg", 415], ["failed", 500]] as const) {
    const { service } = build({}, () => ({ ok: false, code }));
    const error = await refusal(() => service.fingerprint("robot-a", JPEG));
    expect([error.code, error.status]).toEqual([code, status]);
    service.stop();
  }
});

test("status says whether the part is ready, building or missing the model", async () => {
  expect(build({ supported: () => false }).service.status().state).toBe("unsupported");
  const missing = build({ modelPath: () => null }).service.status();
  expect(missing.state).toBe("needs-setup");
  expect(missing.model).toBe(false);
  const { service } = build();
  await service.fingerprint("robot-a", JPEG);
  expect(service.status()).toMatchObject({ state: "idle", model: true });
  service.stop();
});

test("the pinned model is the exact upstream revision with a checksum, installed with Look", () => {
  const pin = STACK_IMAGE_TOOL_MODELS.find((candidate) => candidate.id === PLACE_MODEL_ID)!;
  expect(pin.component).toBe("tool-look");
  expect(pin.license).toBe("Apache-2.0");
  expect(pin.revision).toMatch(/^[0-9a-f]{40}$/);
  expect(pin.download!.sha256).toMatch(/^[0-9a-f]{64}$/);
});
