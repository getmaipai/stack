import { describe, expect, test } from "bun:test";
import { createKeyDriver } from "@/lib/browserKeys";
import { parseInput } from "@/routes/browserStream";

const fake = () => { const log: string[] = []; return { log, kb: { down: async (k: string) => { log.push(`+${k}`); }, up: async (k: string) => { log.push(`-${k}`); }, sendCharacter: async (t: string) => { log.push(`c:${t}`); } } }; };

describe("key driver", () => {
  test("Ctrl+A holds Control for the press and lets it go after", async () => {
    const { log, kb } = fake(); const key = createKeyDriver(kb);
    await key({ type: "down", key: "a", mods: 2 }); await key({ type: "up", key: "a", mods: 2 });
    expect(log).toEqual(["+Control", "+a", "-a", "-Control"]);
  });
  test("Ctrl+Shift+Z sends the lower-case key with both modifiers", async () => {
    const { log, kb } = fake(); const key = createKeyDriver(kb);
    await key({ type: "down", key: "Z", mods: 10 }); await key({ type: "up", key: "Z", mods: 10 });
    expect(log).toEqual(["+Control", "+Shift", "+z", "-z", "-Control", "-Shift"]);
  });
  test("a held repeat does not press the modifier twice, and a plain key releases stale modifiers", async () => {
    const { log, kb } = fake(); const key = createKeyDriver(kb);
    await key({ type: "down", key: "Backspace", mods: 2 }); await key({ type: "down", key: "Backspace", mods: 2 });
    await key({ type: "down", key: "Home" });
    expect(log).toEqual(["+Control", "+Backspace", "+Backspace", "-Control", "+Home"]);
  });
  test("characters go through unchanged", async () => {
    const { log, kb } = fake(); await createKeyDriver(kb)({ type: "char", key: "a", text: "a" });
    expect(log).toEqual(["c:a"]);
  });
  test("the socket reader keeps valid modifier bits and drops junk", () => {
    expect(parseInput('{"t":"key","type":"down","key":"a","mods":2}')?.key).toEqual({ type: "down", key: "a", mods: 2 });
    expect(parseInput('{"t":"key","type":"down","key":"a","mods":99}')?.key).toEqual({ type: "down", key: "a" });
    expect(parseInput('{"t":"key","type":"down","key":"a","mods":"2"}')?.key).toEqual({ type: "down", key: "a" });
  });
});
