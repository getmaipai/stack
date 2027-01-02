import { expect, test } from "bun:test";
import { VoiceSeparateService } from "@/separate/separate";
import { b64, fakeVoiceSeparate, tone, wav } from "./helpers/voiceSeparateFake";

const AUDIO = b64(wav(tone(2)));
const tick = () => new Promise((done) => setImmediate(done));

test("the worker starts on the first call and stays warm for the second", async () => {
  const fake = fakeVoiceSeparate();
  const service = new VoiceSeparateService(fake.deps);
  expect(fake.spawned).toBe(0);
  await service.separate(AUDIO);
  await service.separate(AUDIO);
  expect([fake.spawned, fake.killed, fake.released]).toEqual([1, 0, 0]);
  service.stop();
  expect([fake.killed, fake.released]).toEqual([1, 1]);
});

test("the idle timer unloads the worker and frees its memory", async () => {
  const before = process.env.VOICE_SEPARATE_IDLE_MS;
  process.env.VOICE_SEPARATE_IDLE_MS = "10";
  try {
    const fake = fakeVoiceSeparate();
    const service = new VoiceSeparateService(fake.deps);
    await service.separate(AUDIO);
    await new Promise((done) => setTimeout(done, 40));
    expect([fake.killed, fake.released]).toEqual([1, 1]);
    await service.separate(AUDIO);
    expect(fake.spawned).toBe(2);
    service.stop();
  } finally {
    if (before === undefined) delete process.env.VOICE_SEPARATE_IDLE_MS; else process.env.VOICE_SEPARATE_IDLE_MS = before;
  }
});

test("stopIfIdle refuses while a request runs and unloads once it is done", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((done) => { finish = done; });
  const fake = fakeVoiceSeparate({ embed: async () => { await gate; return [1, 0, 0]; } });
  const service = new VoiceSeparateService(fake.deps);
  expect(service.stopIfIdle()).toBe(false);
  const running = service.separate(AUDIO, [1, 0, 0]);
  await tick();
  expect(service.stopIfIdle()).toBe(false);
  expect(fake.killed).toBe(0);
  finish();
  await running;
  expect(service.stopIfIdle()).toBe(true);
  expect([fake.killed, fake.released]).toEqual([1, 1]);
});

test("a memory refusal is a 503 no_memory and starts nothing", async () => {
  const fake = fakeVoiceSeparate({ hold: async () => "The computer is full." });
  const service = new VoiceSeparateService(fake.deps);
  await expect(service.separate(AUDIO)).rejects.toMatchObject({ code: "no_memory", status: 503 });
  expect(fake.spawned).toBe(0);
});

test("a worker crash is a 500 failed, and the next call starts a new worker", async () => {
  const fake = fakeVoiceSeparate();
  const service = new VoiceSeparateService(fake.deps);
  fake.crashNext = true;
  await expect(service.separate(AUDIO)).rejects.toMatchObject({ code: "failed", status: 500 });
  expect(fake.released).toBe(1);
  expect((await service.separate(AUDIO)).streams).toHaveLength(2);
  expect(fake.spawned).toBe(2);
  service.stop();
});

test("a worker that cannot start releases its memory", async () => {
  const fake = fakeVoiceSeparate({ spawn: async () => { throw new Error("boom"); } });
  await expect(new VoiceSeparateService(fake.deps).separate(AUDIO)).rejects.toMatchObject({ code: "failed", status: 500 });
  expect(fake.released).toBe(1);
});

test("each score is the cosine of the reference and that stream's embedding", async () => {
  const fake = fakeVoiceSeparate({}, [[3, 4, 0], [-4, 3, 0]]);
  const service = new VoiceSeparateService(fake.deps);
  const { streams } = await service.separate(AUDIO, [6, 8, 0]);
  expect(streams[0]!.score).toBeCloseTo(1, 10);
  expect(streams[1]!.score).toBeCloseTo(0, 10);
  const other = await service.separate(AUDIO, [1, 0, 0]);
  expect(other.streams[0]!.score).toBeCloseTo(0.6, 10);
  expect(other.streams[1]!.score).toBeCloseTo(-0.8, 10);
  service.stop();
});

test("scores are null with no reference, and nothing is embedded", async () => {
  const fake = fakeVoiceSeparate();
  const service = new VoiceSeparateService(fake.deps);
  expect((await service.separate(AUDIO)).streams.map((s) => s.score)).toEqual([null, null]);
  expect(fake.embedded).toBe(0);
  service.stop();
});

test("a silent or too short stream scores null, as does one the embedder cannot take", async () => {
  for (const second of [new Float32Array(32_000), tone(0.5)]) {
    const fake = fakeVoiceSeparate({}, [[1, 0, 0]], [tone(2), second]);
    const service = new VoiceSeparateService(fake.deps);
    expect((await service.separate(AUDIO, [1, 0, 0])).streams.map((s) => s.score)).toEqual([1, null]);
    expect(fake.embedded).toBe(1);
    service.stop();
  }
  for (const embed of [async () => null, async () => { throw new Error("stt is off"); }]) {
    const fake = fakeVoiceSeparate({ embed });
    const service = new VoiceSeparateService(fake.deps);
    expect((await service.separate(AUDIO, [1, 0, 0])).streams.map((s) => s.score)).toEqual([null, null]);
    service.stop();
  }
});

for (const step of ["hold", "spawn"] as const) {
  test(`stop while the first call waits on ${step} cancels it and leaves no worker`, async () => {
    let finish!: () => void;
    const gate = new Promise<void>((done) => { finish = done; });
    const fake = fakeVoiceSeparate();
    const original = fake.deps[step] as () => Promise<unknown>;
    fake.deps[step] = (async () => { await gate; return original(); }) as never;
    const service = new VoiceSeparateService(fake.deps);
    const first = service.separate(AUDIO);
    const queued = service.separate(AUDIO);
    // Captured, not awaited: `expect().rejects` would block here, before the gate opens.
    const outcomes = Promise.all([first, queued].map((call) => call.then(() => "answered", (error: { code: string }) => error.code)));
    await tick();
    service.stop();
    finish();
    expect(await outcomes).toEqual(["failed", "failed"]);
    expect(fake.spawned).toBe(step === "spawn" ? 1 : 0);
    expect(fake.killed).toBe(fake.spawned);
    expect(fake.released).toBe(1);
    expect(service.stopIfIdle()).toBe(false);
    // A later call starts afresh.
    expect((await service.separate(AUDIO)).streams).toHaveLength(2);
    service.stop();
  });
}
