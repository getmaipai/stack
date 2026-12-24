import { expect, test } from "bun:test";
import { join } from "node:path";

// SIDECAR-EMPTY-01: runs the Python sidecar tests (a stub stands in for the ddgs library; no network).
test("ddgs sidecar: backend fall-through, one shortened retry, 429 only when every backend is blocked", async () => {
  const proc = Bun.spawn(["python3", join(import.meta.dir, "py", "test_ddgs_sidecar.py")], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) console.error(out, err);
  expect(code).toBe(0);
}, 60_000);
