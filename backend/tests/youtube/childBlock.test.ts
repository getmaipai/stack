import { describe, expect, test } from "bun:test";
import { classifyChildBlock } from "@/media/childBlock";
describe("yt-dlp block classification", () => {
 test("does not stop on a sign-in warning but does on an error", () => {
  expect(classifyChildBlock("WARNING: [youtube] log in to confirm your age")).toBeNull();
  expect(classifyChildBlock("ERROR: [youtube] Please sign in to confirm")).toBe("sign_in_wall");
  expect(classifyChildBlock("WARNING: HTTP Error 429: Too Many Requests")).toBe("http_429");
 });
});
