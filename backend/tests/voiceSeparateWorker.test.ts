import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceSeparateCommand, voiceSeparateSpec, voiceSeparateWorkerEnv, voiceSeparateWorkerHandle } from "@/separate/worker";

const SRC = join(import.meta.dir, "..", "src", "separate");
const join2 = (a: Uint8Array, b: Uint8Array) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

function frame(header: unknown, audio: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const sizes = new Uint8Array(8);
  const view = new DataView(sizes.buffer);
  view.setUint32(0, head.length);
  view.setUint32(4, audio.length);
  return join2(sizes, join2(head, audio));
}

/** A child process that answers with whatever the test pushes. */
function fakeChild() {
  const written: Uint8Array[] = [];
  let push!: (chunk: Uint8Array) => void;
  let close!: () => void;
  let exit!: (code: number) => void;
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => { push = (chunk) => c.enqueue(chunk); close = () => c.close(); } });
  const exited = new Promise<number>((done) => { exit = done; });
  const child = { stdin: { write: (d: Uint8Array) => { written.push(d.slice()); }, flush() {} }, stdout, stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }), exited, kill: () => { exit(143); } };
  return { child, written, push: (c: Uint8Array) => push(c), die: () => { close(); exit(1); } };
}

test("a request is framed as two lengths, a JSON header and float32 samples; a split reply is put back together", async () => {
  const fake = fakeChild();
  const worker = voiceSeparateWorkerHandle(fake.child, "/verified/model.pt");
  const answer = worker.request(Float32Array.from([0.5, -0.5]));
  const sent = fake.written[0]!;
  const view = new DataView(sent.buffer, sent.byteOffset, sent.byteLength);
  const headLength = view.getUint32(0);
  expect(view.getUint32(4)).toBe(8);
  expect(JSON.parse(new TextDecoder().decode(sent.subarray(8, 8 + headLength)))).toEqual({ model: "/verified/model.pt" });
  expect([...new Float32Array(sent.slice(8 + headLength).buffer)]).toEqual([0.5, -0.5]);
  const reply = frame({ ok: true, ms: 7 }, new Uint8Array(Float32Array.from([1, 2, 3, 4]).buffer));
  fake.push(reply.slice(0, 5));
  fake.push(reply.slice(5));
  expect(await answer).toEqual({ ok: true, ms: 7, streams: [Float32Array.from([1, 2]), Float32Array.from([3, 4])] });
  worker.kill();
});

test("a worker that dies, or answers with the wrong amount of audio, is a failed reply", async () => {
  const short = fakeChild();
  const first = voiceSeparateWorkerHandle(short.child, "/m.pt");
  const wrong = first.request(new Float32Array(4));
  short.push(frame({ ok: true, ms: 1 }, new Uint8Array(8)));
  expect((await wrong).ok).toBe(false);
  first.kill();
  const dying = fakeChild();
  const pending = voiceSeparateWorkerHandle(dying.child, "/m.pt").request(new Float32Array(4));
  dying.die();
  expect((await pending).ok).toBe(false);
});

test("the worker process gets no secrets or proxies and cannot reach the Hub", () => {
  const names = ["HF_TOKEN", "OPENAI_API_KEY", "MY_SECRET", "HTTPS_PROXY", "http_proxy", "STACK_SECRETS_KEY"];
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = "x";
  try {
    const env = voiceSeparateWorkerEnv();
    for (const name of names) expect(env[name]).toBeUndefined();
    expect(env).toMatchObject({ HF_HUB_OFFLINE: "1" });
  } finally {
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  }
});

test("every package in the lock is pinned with a hash, the set is closed and installed without extras", () => {
  const lock = readFileSync(join(SRC, "voice-separate.darwin-arm64.requirements.txt"), "utf8");
  const entries = lock.split(/\n(?=[a-z0-9])/i).filter((block) => /^[a-z0-9]/i.test(block));
  expect(entries.length).toBeGreaterThan(5);
  for (const entry of entries) {
    expect(entry).toMatch(/^[A-Za-z0-9._-]+==\S+/);
    expect(entry).toContain("--hash=sha256:");
  }
  const names = entries.map((entry) => entry.split("==")[0]);
  expect(names).toEqual(expect.arrayContaining(["clearvoice", "torch", "numpy", "einops", "rotary-embedding-torch", "torchinfo"]));
  for (const heavy of ["opencv-python", "torchvision", "librosa", "scenedetect", "huggingface-hub"]) expect(names).not.toContain(heavy);
  expect(voiceSeparateSpec().noDeps).toBe(true);
});

test("the Python worker speaks the same framing, writes only replies to stdout and says nothing when it fails", async () => {
  const python = Bun.which("python3");
  if (!python) return console.warn("skipped: no python3 on this computer");
  const child = Bun.spawn([python, "-I", join(SRC, "separate_worker.py")], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(frame({ model: "/nonexistent.pt" }, new Uint8Array(16)));
  child.stdin.end();
  const [out, err] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text()]);
  const view = new DataView(out);
  expect(view.getUint32(4)).toBe(0);
  expect(JSON.parse(new TextDecoder().decode(new Uint8Array(out, 8, view.getUint32(0))))).toEqual({ ok: false, code: "failed" });
  expect(err).toBe("");
  expect(await child.exited).toBe(0);
});

test("the worker's Python writes no bytecode: isolated mode ignores the variable, so the flag says it", async () => {
  const python = Bun.which("python3");
  if (!python) return console.warn("skipped: no python3 on this computer");
  const dir = mkdtempSync(join(tmpdir(), "voice-flags-"));
  try {
    const probe = join(dir, "probe.py");
    writeFileSync(probe, "import sys; print(sys.flags.isolated, int(sys.dont_write_bytecode))");
    const child = Bun.spawn(voiceSeparateCommand(python, probe), { stdout: "pipe", env: voiceSeparateWorkerEnv() });
    expect((await new Response(child.stdout).text()).trim()).toBe("1 1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
