// FACE-LM-01: image-tools `face_landmarks` finds the largest face's box, eyes and mouth (Apple Vision) and decides nothing else.
// tests/fixtures/generated-face-320.jpg is a generated picture (not a photo of anyone). The Apple helper tests run on a Mac with swiftc only.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_TOOLS_OPERATIONS, ImageToolsService, shapeFace, type ImageToolsDeps, type WorkerHandle, type WorkerReply, type WorkerRequest } from "@/imagetools/imageTools";

const dir = mkdtempSync(join(tmpdir(), "facelm-"));
const FACE = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "generated-face-320.jpg")));
const SOURCE = join(import.meta.dir, "..", "src", "imagetools", "facelandmarks.swift");
const APPLE = process.platform === "darwin" && !!Bun.which("swiftc");

const KEYS_FOUND = ["box", "compute_ms", "confidence", "found", "left_eye", "mouth", "right_eye"];
const point = (value: unknown) => { const p = value as { x: number; y: number }; expect(Object.keys(p).sort()).toEqual(["x", "y"]); expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(1); expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThanOrEqual(1); return p; };

test("face_landmarks is a public operation that needs no model and reaches the worker with the face helper", async () => {
  expect((IMAGE_TOOLS_OPERATIONS as readonly string[]).includes("face_landmarks")).toBe(true);
  const requests: WorkerRequest[] = [];
  const deps = {
    requirements: () => "requirements.txt", ensureEnvironment: async () => {}, ensureHelper: async () => null, ensureFaceHelper: async () => "/helper/facelandmarks", modelPath: () => null, tmpDir: () => dir,
    hold: async () => ({ release: () => {} }),
    spawn: async (): Promise<WorkerHandle> => ({ exited: new Promise<number>(() => {}), kill: () => {}, send: async (request: WorkerRequest): Promise<WorkerReply> => { requests.push(request); return { id: request.id, ok: true, width: 320, height: 320, engine: "apple-vision", model: "VNDetectFaceLandmarksRequest", ms: 40, face: { found: true, x: 0.29, y: 0.25, w: 0.44, h: 0.44, left_eye: { x: 0.43, y: 0.37 }, right_eye: { x: 0.59, y: 0.37 }, mouth: { x: 0.51, y: 0.55 }, confidence: 1, compute_ms: 31 } }; } }),
  } as unknown as ImageToolsDeps;
  const service = new ImageToolsService(deps);
  const result = await service.run({ operation: "face_landmarks", image: FACE });
  expect(requests[0]).toMatchObject({ op: "face_landmarks", face_helper: "/helper/facelandmarks" });
  expect(result.png.length).toBe(0);
  expect(Object.keys(result.face!).sort()).toEqual(KEYS_FOUND);
  expect(result.face).toEqual({ found: true, box: { x: 0.29, y: 0.25, w: 0.44, h: 0.44 }, left_eye: { x: 0.43, y: 0.37 }, right_eye: { x: 0.59, y: 0.37 }, mouth: { x: 0.51, y: 0.55 }, confidence: 1, compute_ms: 31 });
  service.stop();
});

test("shapeFace gives the same keys for no face, and drops anything the finder was not asked for", () => {
  const none = shapeFace({ found: false, compute_ms: 12 } as never);
  expect(none).toEqual({ found: false, box: null, left_eye: null, right_eye: null, mouth: null, confidence: 0, compute_ms: 12 });
  const extra = shapeFace({ found: true, x: 0.1, y: 0.2, w: 0.3, h: 0.3, left_eye: { x: 0.2, y: 0.3 }, right_eye: { x: 0.3, y: 0.3 }, mouth: { x: 0.25, y: 0.4 }, confidence: 0.9, compute_ms: 5, age: 40, identity: "x" } as never);
  expect(Object.keys(extra).sort()).toEqual(KEYS_FOUND);
});

test.skipIf(!APPLE)("the Apple helper finds the face, eyes and mouth of a generated face and says found:false on a flat grey picture", async () => {
  const helper = join(dir, "facelandmarks");
  const build = Bun.spawnSync(["swiftc", "-O", SOURCE, "-o", helper], { env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(dir, "cache") } });
  expect(build.exitCode).toBe(0);
  const run = (file: string) => JSON.parse(Bun.spawnSync([helper, file], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim().split("\n").at(-1)!);
  const raw = run(join(import.meta.dir, "fixtures", "generated-face-320.jpg"));
  const face = shapeFace({ ...raw, compute_ms: 1 });
  expect(Object.keys(face).sort()).toEqual(KEYS_FOUND);
  expect(face.found).toBe(true);
  const box = face.box!;
  expect(box.w).toBeGreaterThan(0.2); expect(box.x + box.w).toBeLessThanOrEqual(1.0001);
  const left = point(face.left_eye), right = point(face.right_eye), mouth = point(face.mouth);
  expect(left.x).toBeLessThan(right.x);
  for (const p of [left, right, mouth]) { expect(p.x).toBeGreaterThan(box.x); expect(p.x).toBeLessThan(box.x + box.w); expect(p.y).toBeGreaterThan(box.y); expect(p.y).toBeLessThan(box.y + box.h); }
  expect(mouth.y).toBeGreaterThan(left.y);
  expect(face.confidence).toBeGreaterThan(0.5);
  // A flat grey picture is a normal answer, never an error.
  const grey = join(dir, "grey.ppm");
  writeFileSync(grey, Buffer.concat([Buffer.from("P6\n64 64\n255\n"), Buffer.alloc(64 * 64 * 3, 128)]));
  const png = join(dir, "grey.png");
  expect(Bun.spawnSync(["sips", "-s", "format", "png", grey, "--out", png]).exitCode).toBe(0);
  expect(existsSync(png)).toBe(true);
  expect(shapeFace({ ...run(png), compute_ms: 1 })).toEqual({ found: false, box: null, left_eye: null, right_eye: null, mouth: null, confidence: 0, compute_ms: 1 });
}, 120_000); // the swiftc -O build alone takes several seconds

afterAll(() => { /* the temp folder is small and under the system temp dir */ });
