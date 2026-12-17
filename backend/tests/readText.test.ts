// PERCEPT-11: POST /v1/images/text/read. One JPEG in, lines, boxes and a language out, in memory only.
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { readTextRoutes } from "@/routes/readText";
import { readTextService } from "@/readText/readText";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures", name)).arrayBuffer();
const post = (bytes: ArrayBuffer | Uint8Array, type = "image/jpeg") => {
  const form = new FormData();
  form.set("image", new File([bytes], "a.jpg", { type }));
  return readTextRoutes.request("/images/text/read", { method: "POST", body: form });
};

test("the route returns what the reader said", async () => {
  const spy = spyOn(readTextService, "read").mockResolvedValue({ lines: [{ text: "Hola", box: [0.1, 0.2, 0.5, 0.3], confidence: 0.9 }], language: "es", cost: { ms: 3 } });
  const answer = await post(new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ lines: [{ text: "Hola", box: [0.1, 0.2, 0.5, 0.3], confidence: 0.9 }], language: "es", cost: { ms: 3 } });
  spy.mockRestore();
});

test("something that is not a JPEG is refused with what to send", async () => {
  const answer = await post(new TextEncoder().encode("hello"));
  expect(answer.status).toBe(415);
  expect(((await answer.json()) as { error: string }).error).toContain("JPEG");
});

// The real reader: macOS with swiftc. Elsewhere it is skipped.
test.skipIf(process.platform !== "darwin" || !Bun.which("swiftc"))("a Spanish and a Portuguese picture are read and tagged", async () => {
  for (const [file, language, words] of [["read-es.jpg", "es", "Nivel de batería"], ["read-pt.jpg", "pt-BR", "Configurações do telefone"]] as const) {
    const result = await readTextService.read(new Uint8Array(await fixture(file)));
    expect(result.language).toBe(language);
    expect(result.lines.map((l) => l.text).join("\n")).toContain(words);
    for (const line of result.lines) {
      expect(line.box).toHaveLength(4);
      expect(line.box[0]).toBeLessThan(line.box[2]);
      expect(line.box[1]).toBeLessThan(line.box[3]);
      for (const n of line.box) { expect(n).toBeGreaterThanOrEqual(0); expect(n).toBeLessThanOrEqual(1); }
    }
  }
}, 180_000);
