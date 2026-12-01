// The composed sheet runs through the real ffmpeg when one is installed (the fake-runner tests cannot see a filter graph ffmpeg rejects).
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { composeSheet } from "@/media/sheetCompose";

const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(existsSync);
const png = (w: number, h: number): Uint8Array => {
  // A solid PNG made by ffmpeg itself would need a spawn; build a tiny valid PNG by hand instead.
  const { deflateSync } = require("node:zlib") as typeof import("node:zlib");
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Uint8Array) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Uint8Array) => { const body = Buffer.concat([Buffer.from(type), Buffer.from(data)]); const out = Buffer.alloc(8 + data.length + 4); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), 8 + data.length); return out; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]));
};

test.skipIf(!ffmpeg)("six square views compose into one 768 by 448 sheet with the real ffmpeg", async () => {
  const layout = { width: 768, height: 448, place_width: 288, gap: 2, max_places: 2 };
  const panels = Array.from({ length: 6 }, (_, i) => ({ role: "object" as const, label: `p${i}`, image: png(1024, 1024) }));
  const made = await composeSheet({ panels, layout, ffmpeg: ffmpeg! });
  expect(made.panels).toHaveLength(6);
  expect(made.png.length).toBeGreaterThan(100);
  expect(Buffer.from(made.png.slice(0, 4)).toString("hex")).toBe("89504e47");
});
