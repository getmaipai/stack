import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { createRoute, __resetEgressForTests } from "@/egress/store";
import { registerMediaJobs, resetMediaDepsForTests, setFileDownloadAllowPrivateForTests, setMediaDepsForTests } from "@/media/jobs";
import { __resetRootsForTests, setRoots, jobsDir } from "@/media/paths";
import { cancelJob, getJob, submitJob } from "@/lib/jobs";
import { app } from "@/app";

const body = new TextEncoder().encode("file bytes from fake endpoint\n");
let scratch = "";
const servers: Array<ReturnType<typeof Bun.serve>> = [];
let shared: ReturnType<typeof Bun.serve>;
let hits = 0;
let directHits = 0;
let servedBody: Uint8Array = body;
let servedLength: string | null = null;
function server(fetch: (request: Request) => Response | Promise<Response>): ReturnType<typeof Bun.serve> {
  const value = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(value);
  return value;
}
async function start(input: Record<string, unknown>) {
  const response = await app.request("/stack/v1/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "file.download", input }) });
    const value = await response.json() as { job?: { id: string }; error?: string };
    if (response.status !== 202 || !value.job) throw new Error(value.error ?? `job refused: ${response.status}`);
    return value.job;
}
async function settled(id: string) {
  for (let i = 0; i < 200; i++) {
    const job = getJob(id)!;
    if (["done", "failed", "cancelled"].includes(job.state)) return job;
    await Bun.sleep(10);
  }
  throw new Error("job did not settle");
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "stack-file-download-"));
  __resetRootsForTests();
  setRoots({ read: [], write: [scratch] });
  __resetEgressForTests();
  setFileDownloadAllowPrivateForTests(false);
  // The per-host pace belongs to the site list, not to these tests: use a limiter that never waits.
  setMediaDepsForTests({ limiter: { admission: () => ({ ok: true, waitMs: 0 }), started: () => {}, record: () => {} } as never });
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
  registerMediaJobs();
  shared = server((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/proxy" || path === "/file") { hits++; return new Response(servedBody, { headers: servedLength === null ? {} : { "content-length": servedLength } }); }
    if (path === "/slow") return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1024)); } }));
    directHits++;
    return new Response(body);
  });
  hits = 0; directHits = 0; servedBody = body; servedLength = null;
});
afterEach(() => {
  resetMediaDepsForTests();
  for (const value of servers.splice(0)) value.stop(true);
  __resetEgressForTests();
  setFileDownloadAllowPrivateForTests(false);
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
  rmSync(scratch, { recursive: true, force: true });
});

describe("file.download job", () => {
  test("downloads through the selected route and reports sha256", async () => {
    createRoute({ name: "vpn-1", url: `http://127.0.0.1:${shared.port}` });
    const job = await start({ url: "http://example.test/proxy", folder: scratch, file_name: "result.bin", egress: "vpn-1" });
    const done = await settled(job.id);
    expect(done.state).toBe("done");
    expect(done.result).toMatchObject({ bytes: body.length, sha256: createHash("sha256").update(body).digest("hex"), route: "vpn-1" });
    const path = (done.result as { path: string }).path;
    expect([...readFileSync(path)]).toEqual([...body]);
  });

  test("enforces the cap when Content-Length is absent or false", async () => {
    setFileDownloadAllowPrivateForTests(true);
    for (const length of [null, "2"]) {
      servedBody = new Uint8Array(8); servedLength = length;
      const job = await start({ url: `http://127.0.0.1:${shared.port}/proxy`, folder: scratch, max_bytes: 4 });
      const done = await settled(job.id);
      expect(done.state).toBe("failed");
      expect(readdirSync(jobsDir()).flatMap((d) => readdirSync(join(jobsDir(), d)))).toHaveLength(0);
    }
  });

  test("refuses hostile file names", () => {
    for (const file_name of ["../x", "/absolute", ".hidden", "bad\0name"]) {
      const result = submitJob({ caller: "household", kind: "file.download", input: { url: "https://example.test/x", folder: scratch, file_name } });
      expect(result).toMatchObject({ refused: true, code: "bad_input", status: 422 });
    }
    // The schema permits punctuation that safeName would normalize.
    setFileDownloadAllowPrivateForTests(true);
    const altered = submitJob({ caller: "household", kind: "file.download", input: { url: "http://127.0.0.1:1/x", folder: scratch, file_name: "a?b" } });
    expect(altered).toHaveProperty("job");
  });

  test("cancel removes a partial temporary file", async () => {
    setFileDownloadAllowPrivateForTests(true);
    const origin = shared;
    const job = await start({ url: `http://127.0.0.1:${origin.port}/slow`, folder: scratch });
    await Bun.sleep(100);
    cancelJob(job.id);
    const done = await settled(job.id);
    expect(done.state).toBe("cancelled");
    expect(readdirSync(jobsDir()).flatMap((d) => readdirSync(join(jobsDir(), d)))).toHaveLength(0);
  });

  test("a down route sends no direct request", async () => {
    createRoute({ name: "vpn-down", url: "http://127.0.0.1:1" });
    const job = await start({ url: "http://example.test/proxy", folder: scratch, egress: "vpn-down" });
    const done = await settled(job.id);
    expect(done.state).toBe("failed");
    expect(done.reason).toContain("no direct connection was tried");
    expect(directHits).toBe(0);
  });

  test("without a route, the download goes direct", async () => {
    setFileDownloadAllowPrivateForTests(true);
    const job = await start({ url: `http://127.0.0.1:${shared.port}/file`, folder: scratch, file_name: "direct.bin" });
    const done = await settled(job.id);
    expect(done.state).toBe("done");
    expect(done.result).toMatchObject({ route: "direct", sha256: createHash("sha256").update(body).digest("hex") });
  });
});
