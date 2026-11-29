// BROWSER-04a: the viewer socket's guards and input parsing. The live picture is checked in the real-machine run.
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { inputAuthorized, originAllowed, parseInput } from "@/routes/browserStream";
import { homeViewToken } from "@/lib/adultView";

describe("viewer stream guards", () => {
  test("only the same host, or a program with no Origin, may open it", () => {
    expect(originAllowed(undefined, "127.0.0.1:8742")).toBe(true);
    expect(originAllowed("http://127.0.0.1:8742", "127.0.0.1:8742")).toBe(true);
    expect(originAllowed("https://example.com", "127.0.0.1:8742")).toBe(false);
    expect(originAllowed("not a url", "127.0.0.1:8742")).toBe(false);
  });
  test("a foreign Origin gets 403 before any session lookup", async () => {
    const response = await app.request("/stack/v1/browser/sessions/anything/stream", { headers: { origin: "https://example.com", host: "127.0.0.1:8742" } });
    expect(response.status).toBe(403);
  });
  test("an unknown session is 404", async () => {
    const response = await app.request("/stack/v1/browser/sessions/nope-nope/stream", { headers: { host: "127.0.0.1:8742" } });
    expect(response.status).toBe(404);
  });
  test("input is parsed into a small closed set and everything else is dropped", () => {
    expect(parseInput('{"t":"pointer","type":"down","x":10,"y":20}')?.pointer).toMatchObject({ type: "down", x: 10, y: 20, button: "left" });
    expect(parseInput('{"t":"key","type":"char","key":"a","text":"a"}')?.key).toEqual({ type: "char", key: "a", text: "a" });
    expect(parseInput('{"t":"pointer","type":"teleport"}')).toBeNull();
    expect(parseInput('{"t":"eval","code":"alert(1)"}')).toBeNull();
    expect(parseInput('{"t":"nav","url":"https://example.com/a"}')?.nav).toBe("https://example.com/a");
    expect(parseInput('{"t":"nav","url":"example.com/a b"}')?.nav).toBe("https://duckduckgo.com/?q=example.com%2Fa%20b");
    expect(parseInput('{"t":"nav","url":"example.com/a"}')?.nav).toBe("https://example.com/a");
    expect(parseInput('{"t":"nav","url":"localhost:3000"}')?.nav).toBe("https://localhost:3000/");
    expect(parseInput('{"t":"nav","url":"cute cats"}')?.nav).toBe("https://duckduckgo.com/?q=cute%20cats");
    expect(parseInput('{"t":"back"}')?.control).toBe("back");
    expect(parseInput('{"t":"reload"}')?.control).toBe("reload");
    expect(parseInput('{"t":"resize","width":900,"height":600}')?.resize).toEqual({ width: 900, height: 600, scale: 1 });
    expect(parseInput('{"t":"resize","width":900,"height":600,"scale":3}')?.resize?.scale).toBe(2);
    expect(parseInput('{"t":"nav","url":"file:///etc/passwd"}')).toBeNull();
    expect(parseInput('{"t":"nav","url":"javascript:alert(1)"}')).toBeNull();
    expect(parseInput("not json")).toBeNull();
    expect(parseInput('{"t":"key","type":"down","key":"' + "x".repeat(41) + '"}')).toBeNull();
  });
});

describe("viewer input needs a credential", () => {
  const headers = (entries: Record<string, string>) => ({ get: (name: string) => entries[name.toLowerCase()] ?? null });
  test("Home's token lets input through; none, a wrong token, or a cookie with no Origin does not", async () => {
    expect(await inputAuthorized(headers({ "x-maipai-home-token": homeViewToken() }))).toBe(true);
    expect(await inputAuthorized(headers({}))).toBe(false);
    expect(await inputAuthorized(headers({ "x-maipai-home-token": "not-the-token" }))).toBe(false);
    expect(await inputAuthorized(headers({ cookie: "stack_admin=abc" }))).toBe(false);
    expect(await inputAuthorized(headers({ cookie: "stack_admin=abc", origin: "http://127.0.0.1:8770" }))).toBe(false);
  });
});
