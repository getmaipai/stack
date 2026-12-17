// PERCEPT-12: a thing or a logo is fingerprinted the way a place is, with the same DINOv2 model.
import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { placeRoutes } from "@/routes/place";
import { placeService, placeWorkerHandle } from "@/place/place";

const JPEG = new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const post = (fields: Record<string, string>) => {
  const form = new FormData();
  form.set("image", new File([JPEG], "a.jpg", { type: "image/jpeg" }));
  form.set("source", "robot-a");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return placeRoutes.request("/images/things/fingerprint", { method: "POST", body: form });
};

test("the thing route sends the boxed picture to the same fingerprint service", async () => {
  const spy = spyOn(placeService, "fingerprint").mockResolvedValue({ vector_b64: "AAAAAA==", dims: 1536, model: "m", cost: { ms: 1 } });
  const answer = await post({ box: "[0.1,0.2,0.5,0.6]" });
  expect(answer.status).toBe(200);
  expect((await answer.json()) as { dims: number }).toMatchObject({ dims: 1536 });
  expect(spy.mock.calls[0]![0]).toBe("thing:robot-a");
  expect(spy.mock.calls[0]![2]).toEqual({ box: [0.1, 0.2, 0.5, 0.6] });
  spy.mockRestore();
});

test("a thing with a broken box is refused with what to send", async () => {
  const answer = await post({ box: "nope" });
  expect(answer.status).toBe(422);
  expect(((await answer.json()) as { error: string }).error).toContain("[0.1,0.2,0.5,0.6]");
});

// The real model, where this computer has the pinned file (see the experiment folder); elsewhere it is skipped and says nothing.
const LAB = join(homedir(), "scratch/maipai-weights/percept-fingerprint");
const MODEL = join(LAB, "dinov2-base.onnx");
const PYTHON = join(LAB, "venv/bin/python");

test.skipIf(!existsSync(MODEL) || !existsSync(PYTHON))("two pictures of one object score closer than two objects", async () => {
  const draw = `
import sys, numpy as np, cv2
def mug(dx, scale, bg):
    im = np.full((480, 640, 3), bg, np.uint8)
    w = int(160*scale); x = 220+dx; y = 140
    cv2.rectangle(im, (x, y), (x+w, y+int(200*scale)), (40, 40, 200), -1)
    cv2.ellipse(im, (x+w, y+int(100*scale)), (int(50*scale), int(60*scale)), 0, -90, 90, (40, 40, 200), int(18*scale))
    cv2.ellipse(im, (x+w//2, y), (w//2, int(20*scale)), 0, 0, 360, (90, 90, 230), -1)
    return im
def clock(bg):
    im = np.full((480, 640, 3), bg, np.uint8)
    cv2.circle(im, (320, 240), 140, (30, 30, 30), 14)
    for a in range(0, 360, 30):
        r = np.radians(a); cv2.line(im, (int(320+110*np.cos(r)), int(240+110*np.sin(r))), (int(320+128*np.cos(r)), int(240+128*np.sin(r))), (30,30,30), 6)
    cv2.line(im, (320, 240), (320, 150), (30,30,30), 8); cv2.line(im, (320, 240), (390, 240), (30,30,30), 8)
    return im
for name, im in (("a", mug(0, 1.0, 200)), ("b", mug(60, 0.85, 170)), ("c", clock(200))):
    cv2.imwrite(sys.argv[1] + "/" + name + ".jpg", im)
`;
  expect(Bun.spawnSync([PYTHON, "-c", draw, LAB]).exitCode).toBe(0);
  const child = Bun.spawn([PYTHON, "-I", join(import.meta.dir, "../src/place/place_worker.py")], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const worker = placeWorkerHandle(child);
  const print = async (name: string) => {
    const reply = await worker.request(MODEL, new Uint8Array(await Bun.file(join(LAB, `${name}.jpg`)).arrayBuffer()), {});
    expect(reply.ok).toBe(true);
    const bytes = Buffer.from(reply.vector_b64!, "base64");
    return new Float32Array(bytes.buffer, bytes.byteOffset, reply.dims!);
  };
  const cosine = (x: Float32Array, y: Float32Array) => {
    let dot = 0, nx = 0, ny = 0;
    for (let i = 0; i < x.length; i++) { dot += x[i]! * y[i]!; nx += x[i]! ** 2; ny += y[i]! ** 2; }
    return dot / Math.sqrt(nx * ny);
  };
  const [a, b, c] = [await print("a"), await print("b"), await print("c")];
  worker.kill();
  console.log(`PERCEPT-12 same object ${cosine(a, b).toFixed(3)}, different objects ${cosine(a, c).toFixed(3)}`);
  expect(cosine(a, b)).toBeGreaterThan(cosine(a, c) + 0.1);
}, 120_000);
