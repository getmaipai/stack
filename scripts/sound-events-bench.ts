import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [base, data, clipPath] = Bun.argv.slice(2);
if (!base || !data || !clipPath) throw new Error("Usage: sound-events-bench.ts BASE DATA_DIR WAV");
const MODEL_ID = "zipformer-small-audio-tagging-2024-04-15";
const installed = JSON.parse(readFileSync(join(data, "installed.json"), "utf8")) as { models: Array<{ id: string; state: string; modelPath: string | null; verifiedAt: string | null }> };
const model = installed.models.find((item) => item.id === MODEL_ID && item.modelPath && item.verifiedAt);
if (!model) throw new Error(`Pinned model missing or unverified: ${MODEL_ID}`);
const token = readFileSync(join(data, "keys/home-view-token"), "utf8").trim();
const wav = readFileSync(clipPath);
if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Fixture is not WAV");
const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
let offset = 12, sampleRate = 0, pcm: Buffer | null = null;
while (offset + 8 <= wav.length) {
  const tag = wav.toString("ascii", offset, offset + 4), size = view.getUint32(offset + 4, true);
  if (tag === "fmt ") sampleRate = view.getUint32(offset + 12, true);
  if (tag === "data") { pcm = wav.subarray(offset + 8, offset + 8 + size); break; }
  offset += 8 + size + (size % 2);
}
if (!pcm || sampleRate !== 16000 || pcm.length < 64000) throw new Error("Expected at least two seconds of 16 kHz fixture audio");
pcm = pcm.subarray(0, 64000);
const headers = { "content-type": "audio/pcm;format=s16le;channels=1", "x-maipai-home-token": token };
const endpoint = `${base}/v1/audio/events?sampleRate=16000`;
const latencies: number[] = [], cpuSamples: number[] = [];
let lastCpuSample = 0;
async function post(body: Buffer): Promise<{ events: Array<{ class: string; score: number }> }> {
  const response = await fetch(endpoint, { method: "POST", headers, body });
  const text = await response.text();
  if (!response.ok) throw new Error(`events route returned ${response.status}: ${text}`);
  return JSON.parse(text) as { events: Array<{ class: string; score: number }> };
}
try {
  // First request loads the native tagger and is excluded from steady-state latency.
  await post(pcm);
  const workerPid = await findWorkerPid();
  const sampler = setInterval(async () => {
    const now = Date.now();
    if (now - lastCpuSample < 900) return;
    lastCpuSample = now;
    const result = await Bun.$`ps -o %cpu= -p ${workerPid}`.quiet().nothrow();
    const cpu = Number(result.stdout.toString().trim());
    if (Number.isFinite(cpu)) cpuSamples.push(cpu);
  }, 250);
  try {
  for (let i = 0; i < 50; i++) {
    const start = performance.now();
    await post(pcm);
    latencies.push(performance.now() - start);
  }
  const speechCount = 10, silenceCount = 10;
  let falsePositives = 0;
  const silence = Buffer.alloc(pcm.length);
  for (let i = 0; i < speechCount + silenceCount; i++) {
    const body = i < speechCount ? pcm : silence;
    if ((await post(body)).events.length > 0) falsePositives++;
  }
  const cpuMean = cpuSamples.length ? cpuSamples.reduce((sum, n) => sum + n, 0) / cpuSamples.length : 0;
  const cpuMax = cpuSamples.length ? Math.max(...cpuSamples) : 0;
  const sorted = [...latencies].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!;
  const perSecond = (ms: number) => ms / 2;
  console.log(`fixture: ${clipPath.split("/").pop()} speech fixture, 2 seconds, 16 kHz mono PCM16`);
  console.log(`sound tagging model: ${MODEL_ID}, pinned checksum verified, ${model.modelPath}`);
  console.log(`requests: 50 steady-state events calls; latency p50=${perSecond(percentile(0.50)).toFixed(2)} ms/audio-second p95=${perSecond(percentile(0.95)).toFixed(2)} ms/audio-second max=${perSecond(sorted.at(-1)!).toFixed(2)} ms/audio-second`);
  console.log(`worker CPU: mean=${cpuMean.toFixed(1)}% max=${cpuMax.toFixed(1)}% from ${cpuSamples.length} one-second ps samples`);
  console.log(`false positives: ${falsePositives}/${speechCount + silenceCount} ordinary-speech and silence clips above event threshold (10 repeats of each fixture class)`);
  console.log(`load average: ${process.env.BENCH_LOAD_AVERAGE ?? "not recorded"}`);
  writeFileSync(join(data, "benchmark-result.json"), JSON.stringify({ latencyMsPerAudioSecond: { p50: perSecond(percentile(0.50)), p95: perSecond(percentile(0.95)), max: perSecond(sorted.at(-1)!) }, workerCpuPercent: { mean: cpuMean, max: cpuMax, samples: cpuSamples }, falsePositives, tested: speechCount + silenceCount, loadAverage: process.env.BENCH_LOAD_AVERAGE ?? null }, null, 2));
  } finally { clearInterval(sampler); }
} finally { /* daemon cleanup is owned by the shell wrapper */ }

async function findWorkerPid(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await Bun.$`pgrep -f 'speech-worker --role stt'`.quiet().nothrow();
    const pid = Number(result.stdout.toString().trim().split(/\s+/).at(-1));
    if (Number.isInteger(pid) && pid > 0) return pid;
    await Bun.sleep(200);
  }
  throw new Error("Speech worker did not start for sound-events route");
}
