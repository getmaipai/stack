import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { app } from "@/app";
import { dataDir } from "@/lib/paths";
import { decodeWave } from "@/speech/audio";
import { createVoiceSeparateRoutes } from "@/routes/voiceSeparate";
import { VoiceSeparateService } from "@/separate/separate";
import { b64, fakeVoiceSeparate, pcm, RATE, tone, wav } from "./helpers/voiceSeparateFake";

const post = (target: { request: typeof app.request }, path: string, body: unknown) =>
  target.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("by default no worker is installed: a good request is a 503 not_installed", async () => {
  const response = await post(app, "/v1/audio/separate", { audio_base64: b64(wav(tone(2))) });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: expect.any(String), code: "not_installed" });
});

test("input limits: bad audio, under 1 s and over 15 s are refused before any worker starts", async () => {
  const fake = fakeVoiceSeparate();
  const routes = createVoiceSeparateRoutes(new VoiceSeparateService(fake.deps));
  const send = async (audio_base64: string) => {
    const response = await post(routes, "/audio/separate", { audio_base64 });
    return [response.status, ((await response.json()) as { code?: string }).code];
  };
  expect(await send("")).toEqual([400, "bad_audio"]);
  expect(await send("not base64!")).toEqual([400, "bad_audio"]);
  expect(await send(b64(new Uint8Array([1, 2, 3])))).toEqual([400, "bad_audio"]);
  expect(await send(b64(new TextEncoder().encode("RIFF but not a wave file")))).toEqual([400, "bad_audio"]);
  expect(await send(b64(wav(tone(0.5))))).toEqual([422, "too_short"]);
  expect(await send(b64(pcm(tone(0.5))))).toEqual([422, "too_short"]);
  expect(await send(b64(wav(new Float32Array(15 * RATE + 16))))).toEqual([413, "too_long"]);
  expect(await send("A".repeat(20_000_000))).toEqual([413, "too_long"]);
  expect((await post(routes, "/audio/separate", {})).status).toBe(400);
  expect(fake.spawned).toBe(0);
});

test("the reply is exactly two 16 kHz mono WAV streams, for WAV and for raw s16le, and nothing reaches disk", async () => {
  const fake = fakeVoiceSeparate();
  const service = new VoiceSeparateService(fake.deps);
  const routes = createVoiceSeparateRoutes(service);
  const before = readdirSync(dataDir, { recursive: true }).map(String).sort();
  for (const audio of [wav(tone(2)), pcm(tone(2)), wav(tone(2), 8_000)]) {
    const response = await post(routes, "/audio/separate", { audio_base64: b64(audio) });
    expect(response.status).toBe(200);
    const reply = (await response.json()) as { model_id: string; sample_rate: number; streams: { audio_base64: string; score: number | null; share: number }[]; ms: number };
    expect(Object.keys(reply).sort()).toEqual(["model_id", "ms", "sample_rate", "streams"]);
    expect(reply).toMatchObject({ model_id: "mossformer2-ss-16k", sample_rate: 16_000, ms: 42 });
    expect(reply.streams).toHaveLength(2);
    for (const stream of reply.streams) {
      expect(stream.score).toBeNull();
      expect(stream.share).toBeCloseTo(0.5, 5);
      const decoded = decodeWave(new Uint8Array(Buffer.from(stream.audio_base64, "base64")));
      expect(decoded.sampleRate).toBe(16_000);
    }
  }
  expect(fake.received).toEqual([2 * RATE, 2 * RATE, 4 * RATE]);
  expect(readdirSync(dataDir, { recursive: true }).map(String).sort()).toEqual(before);
  service.stop();
});

test("a reference of the wrong length, with non-finite numbers or all zeros is a 400", async () => {
  const fake = fakeVoiceSeparate();
  const routes = createVoiceSeparateRoutes(new VoiceSeparateService(fake.deps));
  const audio = b64(wav(tone(2)));
  for (const body of [`[1,0]`, `[1,0,0,0]`, `[]`, `[1,null,0]`, `[1,1e999,0]`, `["1",0,0]`, `[0,0,0]`]) {
    const response = await routes.request("/audio/separate", { method: "POST", headers: { "content-type": "application/json" }, body: `{"audio_base64":"${audio}","reference_embedding":${body}}` });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "bad_reference" });
  }
  expect(fake.spawned).toBe(0);
});

test("audio, embeddings and scores are never logged", async () => {
  const fake = fakeVoiceSeparate({}, [[0.25, 0.5, -0.5], [0, 1, 0]]);
  const service = new VoiceSeparateService(fake.deps);
  const routes = createVoiceSeparateRoutes(service);
  const audio = b64(wav(tone(2)));
  const messages: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...values: unknown[]) => { messages.push(values.join(" ")); };
  try {
    const response = await post(routes, "/audio/separate", { audio_base64: audio, reference_embedding: [0.25, 0.5, -0.5] });
    const reply = (await response.json()) as { streams: { audio_base64: string }[] };
    fake.crashNext = true;
    await post(routes, "/audio/separate", { audio_base64: audio });
    service.stop();
    const all = [...messages, ...fake.logs].join("\n");
    expect(all).not.toContain(audio);
    expect(all).not.toContain(reply.streams[0]!.audio_base64);
    expect(all).not.toContain("0.25");
    expect(all).not.toMatch(/score/i);
  } finally { Object.assign(console, original); }
});

test("a hostile base64 string is refused at once, not matched in quadratic time", async () => {
  const service = new VoiceSeparateService(fakeVoiceSeparate().deps);
  const started = performance.now();
  await expect(service.separate("A" + " ".repeat(160_000) + "!")).rejects.toMatchObject({ code: "bad_audio" });
  expect(performance.now() - started).toBeLessThan(100);
});

test("the request body is capped at about what 15 s of 16 kHz mono WAV needs", async () => {
  const fake = fakeVoiceSeparate();
  const routes = createVoiceSeparateRoutes(new VoiceSeparateService(fake.deps));
  const response = await post(routes, "/audio/separate", { audio_base64: b64(wav(tone(2))), padding: "x".repeat(1_100_000) });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ code: "too_long" });
  // The longest accepted clip still fits, with a reference beside it.
  const full = await post(routes, "/audio/separate", { audio_base64: b64(wav(tone(15))), reference_embedding: [1, 0, 0] });
  expect(full.status).toBe(200);
  expect(fake.spawned).toBe(1);
});

test("a declared sample rate outside 8 to 48 kHz is refused before anything is resampled", async () => {
  const fake = fakeVoiceSeparate();
  const service = new VoiceSeparateService(fake.deps);
  const before = process.memoryUsage().arrayBuffers;
  for (const rate of [1, 0, 7_999, 48_001]) {
    await expect(service.separate(b64(wav(tone(0.125), rate)))).rejects.toMatchObject({ code: "bad_audio", status: 400 });
  }
  expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(20_000_000);
  expect(fake.spawned).toBe(0);
});

const wave = (period: number, level: number, seconds = 2) => Float32Array.from({ length: seconds * RATE }, (_, i) => Math.sin(i / period) * level);
const add = (a: Float32Array, b: Float32Array) => Float32Array.from(a, (x, i) => x + b[i]!);

async function sharesOf(mix: Float32Array, streams: [Float32Array, Float32Array]): Promise<number[]> {
  const service = new VoiceSeparateService(fakeVoiceSeparate({}, [], streams).deps);
  const reply = await service.separate(b64(wav(mix)));
  service.stop();
  return reply.streams.map((stream) => stream.share);
}

test("each stream's share is its part of the input by least squares, whatever level the worker gave it", async () => {
  const one = wave(8, 0.5), two = wave(3, 0.5);
  const shares = await sharesOf(add(wave(8, 0.6), wave(3, 0.3)), [one, two]);
  expect(shares[0]).toBeCloseTo(0.8, 2);
  expect(shares[1]).toBeCloseTo(0.2, 2);
  expect(shares[0]! + shares[1]!).toBeCloseTo(1, 10);
  const alone = await sharesOf(wave(8, 0.6), [one, two]);
  expect(alone[0]).toBeCloseTo(1, 3);
  expect(alone[1]).toBeCloseTo(0, 3);
});

test("shares stay numbers that sum to 1 for a silent stream, two equal streams and silence", async () => {
  const nothing = new Float32Array(2 * RATE);
  expect(await sharesOf(wave(8, 0.5), [nothing, wave(8, 0.5)])).toEqual([0, 1]);
  expect(await sharesOf(wave(8, 0.5), [wave(8, 0.4), wave(8, 0.2)])).toEqual([0.5, 0.5]);
  expect(await sharesOf(nothing, [nothing, nothing])).toEqual([0.5, 0.5]);
});

test("with several references the score is the highest cosine over them; one reference works as before", async () => {
  const fake = fakeVoiceSeparate({}, [[3, 4, 0], [-4, 3, 0]]);
  const service = new VoiceSeparateService(fake.deps);
  const routes = createVoiceSeparateRoutes(service);
  const audio = b64(wav(tone(2)));
  const scores = async (body: object) => {
    const response = await post(routes, "/audio/separate", { audio_base64: audio, ...body });
    expect(response.status).toBe(200);
    return ((await response.json()) as { streams: { score: number }[] }).streams.map((s) => Number(s.score.toFixed(6)));
  };
  expect(await scores({ reference_embeddings: [[1, 0, 0], [0, 1, 0]] })).toEqual([0.8, 0.6]);
  expect(await scores({ reference_embeddings: [[1, 0, 0]] })).toEqual([0.6, -0.8]);
  expect(await scores({ reference_embedding: [1, 0, 0] })).toEqual([0.6, -0.8]);
  service.stop();
});

test("reference_embeddings is 1 to 8 good vectors, and never beside reference_embedding", async () => {
  const fake = fakeVoiceSeparate();
  const routes = createVoiceSeparateRoutes(new VoiceSeparateService(fake.deps));
  const audio = b64(wav(tone(2)));
  const good = [1, 0, 0];
  for (const body of [
    { reference_embeddings: [] },
    { reference_embeddings: Array.from({ length: 9 }, () => good) },
    { reference_embeddings: [good, [1, 0]] },
    { reference_embeddings: [good, [0, 0, 0]] },
    { reference_embeddings: [good, ["1", 0, 0]] },
    { reference_embeddings: [good], reference_embedding: good },
  ]) {
    const response = await post(routes, "/audio/separate", { audio_base64: audio, ...body });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "bad_reference" });
  }
  expect(fake.spawned).toBe(0);
});

test("the longest clip with eight full references still fits the body cap", async () => {
  const fake = fakeVoiceSeparate({ embeddingDim: 192 });
  const service = new VoiceSeparateService(fake.deps);
  const routes = createVoiceSeparateRoutes(service);
  const vector = Array.from({ length: 192 }, (_, i) => -Math.PI / (i + 7) / 1e7);
  const response = await post(routes, "/audio/separate", { audio_base64: "A".repeat(990_000), reference_embeddings: Array.from({ length: 8 }, () => vector) });
  // Past the cap it would be the body's 413; this one is the audio's own length check.
  expect(await response.json()).toMatchObject({ code: "too_long" });
  const full = await post(routes, "/audio/separate", { audio_base64: b64(wav(tone(15))), reference_embeddings: Array.from({ length: 8 }, () => vector) });
  expect(full.status).toBe(200);
  service.stop();
});
