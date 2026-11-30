// BROWSER-19: reads the MPEG transport stream one ffmpeg writes for the hosted browser's screen and sound. Picture and sound come out of the
// SAME process with their own presentation times on ONE clock, so the Stack never has to guess from arrival times which sound belongs to which picture.
// Only what ffmpeg's muxer produces is understood: PAT and PMT to find the two streams, H.264 (type 0x1b) as Annex B access units, a private stream
// (type 0x06) as Opus in the transport stream's access unit wrapper. Nothing here throws on bad bytes: a damaged packet is skipped.

export interface TsUnit {
  kind: "video" | "audio";
  /** Presentation time in milliseconds, counting up from the stream's own start (wraps are unrolled). */
  ptsMs: number;
  /** Video only: the unit holds an IDR picture, so a decoder can start on it. */
  key: boolean;
  data: Uint8Array;
}

const PACKET = 188;
const PAYLOAD_ROOM = 184;
const WRAP = 2 ** 33;

/** The Opus packets inside one transport-stream audio access unit (0x7FE0 prefix, flags, size, optional trims and extension), or null when it is not one. */
export function opusPackets(unit: Uint8Array): Uint8Array[] | null {
  if (unit.length < 3 || unit[0] !== 0x7f || (unit[1]! & 0xe0) !== 0xe0) return null;
  const flags = unit[1]!;
  let at = 2;
  let size = 0;
  for (;;) {
    if (at >= unit.length) return null;
    const byte = unit[at++]!;
    size += byte;
    if (byte !== 0xff) break;
  }
  if (flags & 0x10) at += 2; // start trim
  if (flags & 0x08) at += 2; // end trim
  if (flags & 0x04) { if (at >= unit.length) return null; at += 1 + unit[at]!; } // control extension
  if (size === 0 || at + size > unit.length) return null;
  return [unit.slice(at, at + size)];
}

const hasIdr = (unit: Uint8Array): boolean => {
  for (let i = 0; i + 3 < unit.length; i += 1) {
    if (unit[i] === 0 && unit[i + 1] === 0 && (unit[i + 2] === 1 || (unit[i + 2] === 0 && unit[i + 3] === 1))) {
      const nal = unit[i + 2] === 1 ? unit[i + 3]! : unit[i + 4];
      if (nal !== undefined && (nal & 0x1f) === 5) return true;
    }
  }
  return false;
};

const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

interface Assembly { parts: Uint8Array[]; started: boolean; size: number; want: number | null }

/** The zero point of a set of streams that share one clock (the picture's run and the sound's run): the first stamp any of them showed. */
export class TsOrigin { raw: number | null = null }

export class TsDemuxer {
  constructor(private readonly origin: TsOrigin = new TsOrigin()) {}
  private buffer: Uint8Array = new Uint8Array(0);
  private pmtPid: number | null = null;
  private videoPid: number | null = null;
  private audioPid: number | null = null;
  private readonly assembling = new Map<number, Assembly>();
  private readonly last = new Map<number, { raw: number; abs: number }>();

  push(chunk: Uint8Array): TsUnit[] {
    this.buffer = this.buffer.length === 0 ? chunk : join([this.buffer, chunk]);
    const out: TsUnit[] = [];
    let at = 0;
    while (at + PACKET <= this.buffer.length) {
      if (this.buffer[at] !== 0x47) { at += 1; continue; } // lost sync: slide to the next marker
      this.packet(this.buffer.subarray(at, at + PACKET), out);
      at += PACKET;
    }
    this.buffer = this.buffer.slice(at);
    return out;
  }

  private packet(p: Uint8Array, out: TsUnit[]): void {
    const pid = ((p[1]! & 0x1f) << 8) | p[2]!;
    const pusi = (p[1]! & 0x40) !== 0;
    const afc = (p[3]! >> 4) & 3;
    if ((afc & 1) === 0) return; // no payload
    let at = 4;
    if (afc & 2) at += 1 + p[4]!;
    if (at >= PACKET) return;
    const payload = p.subarray(at);
    if (pid === 0) { this.pat(payload, pusi); return; }
    if (pid === this.pmtPid) { this.pmt(payload, pusi); return; }
    if (pid !== this.videoPid && pid !== this.audioPid) return;
    let assembly = this.assembling.get(pid);
    if (pusi) {
      if (assembly !== undefined && assembly.started) this.finish(pid, assembly, out);
      assembly = { parts: [], started: true, size: 0, want: null };
      this.assembling.set(pid, assembly);
    }
    if (assembly === undefined || !assembly.started) return; // the middle of a unit whose start was missed
    assembly.parts.push(payload.slice());
    assembly.size += payload.length;
    if (pusi && payload.length >= 6) { const declared = (payload[4]! << 8) | payload[5]!; assembly.want = declared === 0 ? null : declared + 6; }
    // A unit with a declared length (sound) is done when it is all here. One without (video) ends at its last packet, which the muxer alone pads
    // with stuffing, so a short packet that does not start the unit closes it now instead of a whole frame later; otherwise the next start does.
    if (assembly.want !== null ? assembly.size >= assembly.want : !pusi && payload.length < PAYLOAD_ROOM) this.finish(pid, assembly, out);
  }

  private section(payload: Uint8Array, pusi: boolean): Uint8Array | null {
    if (!pusi || payload.length < 1) return null;
    const start = 1 + payload[0]!;
    return start < payload.length ? payload.subarray(start) : null;
  }

  private pat(payload: Uint8Array, pusi: boolean): void {
    const s = this.section(payload, pusi);
    if (s === null || s.length < 12 || s[0] !== 0x00) return;
    const end = Math.min(s.length, 3 + (((s[1]! & 0x0f) << 8) | s[2]!)) - 4; // before the CRC
    for (let i = 8; i + 3 < end + 4 && i + 3 < s.length; i += 4) {
      const program = (s[i]! << 8) | s[i + 1]!;
      if (program !== 0) { this.pmtPid = ((s[i + 2]! & 0x1f) << 8) | s[i + 3]!; return; }
    }
  }

  private pmt(payload: Uint8Array, pusi: boolean): void {
    const s = this.section(payload, pusi);
    if (s === null || s.length < 16 || s[0] !== 0x02) return;
    const total = Math.min(s.length, 3 + (((s[1]! & 0x0f) << 8) | s[2]!));
    let i = 12 + (((s[10]! & 0x0f) << 8) | s[11]!);
    while (i + 5 <= total - 4 + 4 && i + 4 < s.length) {
      const type = s[i]!;
      const pid = ((s[i + 1]! & 0x1f) << 8) | s[i + 2]!;
      if (type === 0x1b && this.videoPid === null) this.videoPid = pid;
      else if (type === 0x06 && this.audioPid === null) this.audioPid = pid;
      i += 5 + (((s[i + 3]! & 0x0f) << 8) | s[i + 4]!);
    }
  }

  /** Stamps are 33 bits of 90 kHz ticks and wrap about every 26 hours; each is placed by its circular distance from the last one of its stream (or, for a stream's first, from the shared origin). */
  private unroll(pid: number, raw: number): number {
    if (this.origin.raw === null) this.origin.raw = raw;
    const prev = this.last.get(pid);
    const from = prev?.raw ?? this.origin.raw;
    let diff = (raw - from) % WRAP; if (diff >= WRAP / 2) diff -= WRAP; else if (diff < -WRAP / 2) diff += WRAP;
    const abs = (prev?.abs ?? 0) + diff;
    this.last.set(pid, { raw, abs });
    return abs;
  }

  private finish(pid: number, assembly: Assembly, out: TsUnit[]): void {
    assembly.started = false;
    const pes = join(assembly.parts);
    assembly.parts = [];
    if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return;
    const headerLength = pes[8]!;
    if ((pes[7]! & 0x80) === 0 || headerLength < 5 || 9 + headerLength > pes.length) return; // no time: nothing to place it by
    const hi = pes[9]!;
    const raw = ((hi >> 1) & 7) * 2 ** 30 + (pes[10]! << 22) + ((pes[11]! >> 1) << 15) + (pes[12]! << 7) + (pes[13]! >> 1);
    const ptsMs = this.unroll(pid, raw) / 90;
    const data = pes.subarray(9 + headerLength);
    if (pid === this.videoPid) { if (data.length > 0) out.push({ kind: "video", ptsMs, key: hasIdr(data), data: data.slice() }); return; }
    const packets = opusPackets(data);
    if (packets === null) return;
    for (const [k, packet] of packets.entries()) out.push({ kind: "audio", ptsMs: ptsMs + k * 20, key: false, data: packet });
  }
}
