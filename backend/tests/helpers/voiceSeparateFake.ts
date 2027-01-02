// A fake separation worker and the deps around it, shared by the two voice-separate test files.
import type { VoiceSeparateDeps, VoiceSeparateReply, VoiceSeparateWorker } from "@/separate/separate";

export const RATE = 16_000;

export function tone(seconds: number, level = 0.5): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => Math.sin(i / 8) * level);
}

export function pcm(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((s, i) => view.setInt16(i * 2, Math.round(s * 32767), true));
  return bytes;
}

export function wav(samples: Float32Array, rate = RATE): Uint8Array {
  const data = pcm(samples);
  const bytes = new Uint8Array(44 + data.length);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, text: string) => [...text].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)));
  tag(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); tag(8, "WAVE"); tag(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data");
  view.setUint32(40, data.length, true); bytes.set(data, 44);
  return bytes;
}

export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export interface Fake {
  deps: VoiceSeparateDeps;
  spawned: number;
  killed: number;
  released: number;
  received: number[];
  embedded: number;
  logs: string[];
  /** The next request behaves as a worker that died. */
  crashNext: boolean;
}

/** Each stream embeds to the next vector in `vectors`, in order. */
export function fakeVoiceSeparate(overrides: Partial<VoiceSeparateDeps> = {}, vectors: (number[] | null)[] = [[1, 0, 0], [0, 1, 0]], streams?: [Float32Array, Float32Array]): Fake {
  const fake: Fake = { deps: undefined as unknown as VoiceSeparateDeps, spawned: 0, killed: 0, released: 0, received: [], embedded: 0, logs: [], crashNext: false };
  fake.deps = {
    installed: () => true,
    ensureEnvironment: async () => {},
    hold: async () => ({ release: () => { fake.released += 1; } }),
    spawn: async (): Promise<VoiceSeparateWorker> => {
      fake.spawned += 1;
      let end!: (code: number) => void;
      const exited = new Promise<number>((done) => { end = done; });
      return {
        exited,
        kill: () => { fake.killed += 1; end(143); },
        request: async (samples: Float32Array): Promise<VoiceSeparateReply> => {
          fake.received.push(samples.length);
          if (fake.crashNext) { fake.crashNext = false; end(1); return { ok: false }; }
          return { ok: true, streams: streams ?? [tone(samples.length / RATE, 0.4), tone(samples.length / RATE, 0.2)], ms: 42 };
        },
      };
    },
    embed: async () => vectors[fake.embedded++ % vectors.length] ?? null,
    embeddingDim: 3,
    log: (message) => { fake.logs.push(message); },
    ...overrides,
  };
  return fake;
}
