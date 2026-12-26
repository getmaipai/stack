import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinSharedBuild, materializeRequirements, run } from "@/lib/uvEnvironment";
import { requirementsFileFor } from "@/speech/pocketTts";

test("the requirements file uv syncs is a real file on disk with the pinned hashes", async () => {
  const source = requirementsFileFor("darwin", "arm64")!;
  const root = mkdtempSync(join(tmpdir(), "uvreq-"));
  const target = await materializeRequirements(root, source);
  expect(target.startsWith("/$bunfs")).toBe(false);
  expect(readFileSync(target, "utf8")).toContain("--hash=sha256:");
});

test("a signal that is already aborted kills the uv child at once instead of letting it finish", async () => {
  const stop = new AbortController();
  stop.abort();
  const started = Date.now();
  await expect(run(["sleep", "3"], {}, stop.signal)).rejects.toThrow("cancelled");
  expect(Date.now() - started).toBeLessThan(1500);
});

test("one caller aborting a shared environment build does not fail the caller that joined it", async () => {
  let finish: () => void = () => {};
  let buildSignal: AbortSignal | null = null;
  const start = (signal: AbortSignal) => { buildSignal = signal; return new Promise<void>((done) => { finish = done; }); };
  const first = new AbortController();
  const a = joinSharedBuild("shared-test", start, first.signal);
  const b = joinSharedBuild("shared-test", start, undefined);
  first.abort();
  await expect(a).rejects.toThrow("cancelled");
  expect((buildSignal as AbortSignal | null)?.aborted).toBe(false);
  finish();
  await expect(b).resolves.toBeUndefined();
});

test("the shared build is cancelled once every caller has aborted", async () => {
  let buildSignal: AbortSignal | null = null;
  const start = (signal: AbortSignal) => { buildSignal = signal; return new Promise<void>((_, fail) => signal.addEventListener("abort", () => fail(new Error("stopped")), { once: true })); };
  const one = new AbortController();
  const two = new AbortController();
  const a = joinSharedBuild("shared-test-2", start, one.signal);
  const b = joinSharedBuild("shared-test-2", start, two.signal);
  one.abort();
  expect((buildSignal as AbortSignal | null)?.aborted).toBe(false);
  two.abort();
  await expect(a).rejects.toThrow("cancelled");
  await expect(b).rejects.toThrow("cancelled");
  expect((buildSignal as AbortSignal | null)?.aborted).toBe(true);
});
