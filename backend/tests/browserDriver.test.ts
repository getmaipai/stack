// BROWSER-03a: the pipe framing and the command line. The real browser run is opt-in (STACK_REAL_BROWSER=1) because it needs the container system and the browser image.
import { describe, expect, test } from "bun:test";
import { NulFrames, chromiumCommand } from "@/lib/browserDriver";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("NulFrames", () => {
  test("splits messages and keeps a partial one until its NUL arrives", () => {
    const frames = new NulFrames();
    expect(frames.push(bytes('{"id":1}\0{"id":'))).toEqual(['{"id":1}']);
    expect(frames.push(bytes('2}\0'))).toEqual(['{"id":2}']);
  });
  test("keeps a multi-byte character split across chunks", () => {
    const frames = new NulFrames();
    const whole = bytes('{"t":"é"}\0');
    expect(frames.push(whole.slice(0, 7))).toEqual([]);
    expect(frames.push(whole.slice(7))).toEqual(['{"t":"é"}']);
  });
});

describe("chromiumCommand", () => {
  test("uses the pipe on fds 3 and 4, the proxy, and never a debug port or no-sandbox", () => {
    const command = chromiumCommand("192.0.2.1:8118");
    expect(command).toContain("3<&0 4>&1 1>&2");
    expect(command).toContain("--proxy-server=http://192.0.2.1:8118");
    expect(command).toContain("--remote-debugging-pipe");
    expect(command).not.toContain("--remote-debugging-port");
    expect(command).not.toContain("--no-sandbox");
  });
});
