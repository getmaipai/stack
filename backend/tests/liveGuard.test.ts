import { expect, test } from "bun:test";
import { guardedLookup, LiveServiceRequestError } from "./liveGuard";

test("the DNS guard rejects covered hosts before its underlying lookup and allows invalid fixtures", async () => {
  const seen: string[] = [];
  const lookup = guardedLookup(async (host: string) => { seen.push(host); return "127.0.0.1"; });
  expect(await lookup("fixture.invalid")).toBe("127.0.0.1");
  expect(seen).toEqual(["fixture.invalid"]);
  expect(() => lookup("www.youtube.com")).toThrow(LiveServiceRequestError);
  expect(seen).toEqual(["fixture.invalid"]);
});
