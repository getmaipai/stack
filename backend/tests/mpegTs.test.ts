import { describe, expect, test } from "bun:test";
import { TsDemuxer, opusPackets, type TsUnit } from "@/lib/mpegTs";

// A tiny muxer: PAT, PMT (video 0x100 as H.264, audio 0x101 as private-stream Opus), then PES packets split into 188-byte TS packets.
const ts = (pid: number, pusi: boolean, counter: number, payload: number[]): number[] => {
  const room = 184;
  let head: number[];
  let body = payload;
  if (payload.length < room) { // stuffing in an adaptation field, as a real muxer pads the last packet of a PES
    const pad = room - payload.length;
    head = [0x47, (pusi ? 0x40 : 0) | (pid >> 8), pid & 0xff, 0x30 | (counter & 15), ...(pad === 1 ? [0] : [pad - 1, 0, ...new Array(pad - 2).fill(0xff)])];
  } else head = [0x47, (pusi ? 0x40 : 0) | (pid >> 8), pid & 0xff, 0x10 | (counter & 15)];
  body = payload.slice(0, room);
  return [...head, ...body];
};
const section = (pid: number, table: number[]): number[] => ts(pid, true, 0, [0, ...table]);
const pmt = (): number[] => {
  const body = [0x02, 0xb0, 0, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0x00, 0x1b, 0xe1, 0x00, 0xf0, 0x00, 0x06, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0];
  body[2] = body.length - 3;
  return section(0x1000, body);
};
const pat = (): number[] => {
  const body = [0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0];
  body[2] = body.length - 3;
  return section(0, body);
};
const pts = (ms: number): number[] => { const t = Math.round(ms * 90); return [0x21 | (((t / 2 ** 30) & 7) << 1), (t >> 22) & 0xff, (((t >> 15) & 0x7f) << 1) | 1, (t >> 7) & 0xff, ((t & 0x7f) << 1) | 1]; };
const pes = (stream: number, ms: number, payload: number[], bounded: boolean): number[] => [0, 0, 1, stream, ...(bounded ? [(payload.length + 8) >> 8, (payload.length + 8) & 0xff] : [0, 0]), 0x80, 0x80, 5, ...pts(ms), ...payload];
const packets = (pid: number, bytes: number[], counter: { n: number }): number[] => {
  const out: number[] = [];
  for (let at = 0; at < bytes.length; at += 184) out.push(...ts(pid, at === 0, counter.n++, bytes.slice(at, at + 184)));
  return out;
};
const IDR = [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 1, 2, 3, 0, 0, 0, 1, 0x65, 9, 9];
const DELTA = [0, 0, 0, 1, 0x09, 0x30, 0, 0, 0, 1, 0x41, 7];
const NEXT = (c: { n: number }, ms: number): number[] => packets(0x100, pes(0xe0, ms, DELTA, false), c); // a unit that fits one packet is closed by the next unit's start
const opus = (packet: number[], trim = false): number[] => [0x7f, 0xe0 | (trim ? 0x10 : 0), packet.length, ...(trim ? [0, 120] : []), ...packet];

import { TsOrigin } from "@/lib/mpegTs";

describe("TsDemuxer", () => {
  test("two demuxers sharing an origin put a picture and a sound stamped the same moment at the same time", () => {
    const origin = new TsOrigin();
    const video = new TsDemuxer(origin); const sound = new TsDemuxer(origin);
    const c = { n: 0 }; const a = { n: 0 };
    const v = video.push(new Uint8Array([...pat(), ...pmt(), ...packets(0x100, pes(0xe0, 5000, IDR, false), c), ...NEXT(c, 5033.333)]));
    const au = sound.push(new Uint8Array([...pat(), ...pmt(), ...packets(0x101, pes(0xbd, 5050, opus([1, 2, 3]), true), a), ...packets(0x101, pes(0xbd, 5070, opus([4]), true), a)]));
    expect(v[0]!.ptsMs).toBeCloseTo(0, 1);
    expect(au[0]!.ptsMs).toBeCloseTo(50, 1);
  });

  test("hands each video access unit and each Opus packet out with its own time in ms, key flag read from the IDR NAL", () => {
    const demux = new TsDemuxer();
    const c = { n: 0 }; const a = { n: 0 };
    const stream = new Uint8Array([...pat(), ...pmt(),
      ...packets(0x100, pes(0xe0, 1000, IDR, false), c),
      ...packets(0x101, pes(0xbd, 1010, opus([1, 2, 3], true), true), a),
      ...packets(0x100, pes(0xe0, 1033.333, DELTA, false), c),
      ...packets(0x101, pes(0xbd, 1030, opus([4, 5]), true), a), ...NEXT(c, 1066.667)]);
    const units: TsUnit[] = demux.push(stream);
    const video = units.filter((u) => u.kind === "video");
    const audio = units.filter((u) => u.kind === "audio");
    expect(video.length).toBe(2); // the third is still open: its end is the next start
    expect(video[0]!.key).toBe(true);
    expect(video[0]!.ptsMs).toBeCloseTo(-10, 1); // times count from the first stamp any stream showed (the sound at 1010)
    expect([...video[0]!.data]).toEqual(IDR);
    expect(video[1]!.key).toBe(false);
    expect(video[1]!.ptsMs).toBeCloseTo(23.33, 1);
    expect(audio.map((u) => [...u.data])).toEqual([[1, 2, 3], [4, 5]]);
    expect(audio[1]!.ptsMs).toBeCloseTo(20, 1);
  });

  test("a sound unit that spans packets and whose first packet carries an adaptation field is not cut short", () => {
    const body = [0x7f, 0xe0, 0xff, 215, ...new Array(470).fill(3)]; // 255 + 215 = 470
    const wire = pes(0xbd, 40, body, true);
    // the first packet has a 2-byte adaptation field (flags only), as a muxer writes for a random-access sound unit
    const first = [0x47, 0x40 | 1, 0x01, 0x30, 1, 0x40, ...wire.slice(0, 182)];
    const rest: number[] = [];
    for (let at = 182, n = 1; at < wire.length; at += 184) rest.push(...ts(0x101, false, n++, wire.slice(at, at + 184)));
    const out = new TsDemuxer();
    const got = out.push(new Uint8Array([...pat(), ...pmt(), ...first, ...rest]));
    expect(got.length).toBe(1);
    expect(got[0]!.data.length).toBe(470);
  });

  test("bytes that arrive a few at a time give the same units", () => {
    const c = { n: 0 }; const a = { n: 0 };
    const stream = new Uint8Array([...pat(), ...pmt(), ...packets(0x100, pes(0xe0, 5, IDR, false), c), ...packets(0x101, pes(0xbd, 6, opus([9]), true), a), ...NEXT(c, 40)]);
    const demux = new TsDemuxer();
    const out: TsUnit[] = [];
    for (let at = 0; at < stream.length; at += 37) out.push(...demux.push(stream.slice(at, at + 37)));
    expect(out.map((u) => u.kind).sort()).toEqual(["audio", "video"]);
  });

  test("a unit bigger than one TS packet is put back together", () => {
    const big = [...IDR, ...new Array(900).fill(7)];
    const c = { n: 0 };
    const stream = new Uint8Array([...pat(), ...pmt(), ...packets(0x100, pes(0xe0, 5, big, false), c)]);
    const out = new TsDemuxer().push(stream);
    expect(out.length).toBe(1);
    expect(out[0]!.data.length).toBe(big.length);
  });

  test("a time that wraps past 33 bits keeps counting up", () => {
    const demux = new TsDemuxer();
    const c = { n: 0 };
    const near = (2 ** 33 - 90 * 20) / 90; // 20 ms before the wrap
    const stream = new Uint8Array([...pat(), ...pmt(), ...packets(0x100, pes(0xe0, near, DELTA, false), c), ...packets(0x100, pes(0xe0, near + 40 - 2 ** 33 / 90, DELTA, false), c), ...NEXT(c, 100)]);
    const out = demux.push(stream);
    expect(out.length).toBe(2); // the last is still open
    expect(out[1]!.ptsMs - out[0]!.ptsMs).toBeCloseTo(40, 1);
  });

  test("garbage and a lost sync byte are skipped, not thrown", () => {
    const demux = new TsDemuxer();
    expect(() => demux.push(new Uint8Array([1, 2, 3, 4, 5]))).not.toThrow();
    const c = { n: 0 };
    const out = demux.push(new Uint8Array([...pat(), ...pmt(), ...packets(0x100, pes(0xe0, 5, DELTA, false), c), ...NEXT(c, 40)]));
    expect(out.length).toBe(1);
  });
});

describe("opusPackets", () => {
  test("reads the size, optional trims and extension, and returns the packet", () => {
    expect(opusPackets(new Uint8Array(opus([1, 2, 3])))?.map((p) => [...p])).toEqual([[1, 2, 3]]);
    expect(opusPackets(new Uint8Array(opus([1, 2, 3], true)))?.map((p) => [...p])).toEqual([[1, 2, 3]]);
    const long = new Array(300).fill(5); // sizes of 255 or more use extra bytes
    expect(opusPackets(new Uint8Array([0x7f, 0xe0, 0xff, 45, ...long]))?.[0]!.length).toBe(300);
  });
  test("not an Opus access unit", () => { expect(opusPackets(new Uint8Array([1, 2, 3]))).toBeNull(); });
});
