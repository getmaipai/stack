import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { app } from "@/app";
import { __resetJobsForTests, waitForJob } from "@/lib/jobs";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { createRoute, putRule, __resetEgressForTests } from "@/egress/store";
import { relayStats, startRelay, __resetRelayForTests } from "@/egress/relay";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { parseFetchedItem } from "@/media/commands";
import { resetServiceWallForTests } from "@/egress/serviceWall/wall";
import { serviceWall } from "@/egress/serviceWall/wall";
import { dataDir } from "@/lib/paths";
import { registerMediaJobs, resetMediaDepsForTests, setMediaDepsForTests } from "@/media/jobs";
import { __resetRootsForTests, jobsDir, setRoots } from "@/media/paths";
import type { Runner, RunResult } from "@/media/run";
import type { MediaToolbox } from "@/media/tools";

const host = "yt.route.fixture.invalid";
let root: string;
let proxy: ReturnType<typeof Bun.serve>;
let seen: Array<{ args: string[]; env: Record<string, string> }> = [];
let stopRelay: (() => Promise<void>) | null = null;
let response: Partial<RunResult> = {};
let printedItem = false;
let lastReply: { status: number; body: string } | null = null;
const toolbox: MediaToolbox = { installed: () => true, path: async (tool) => `/fake/bin/${tool}` };

beforeEach(async () => {
  __resetJobsForTests(); __resetRootsForTests(); __resetEgressForTests(); __resetRelayForTests(); resetServiceWallForTests();
  db.delete(egressRules).run(); db.delete(egressRoutes).run();
  root = realpathSync(mkdtempSync(join(tmpdir(), "child-route-"))); setRoots({ read: [root], write: [root] });
  addFixtureHost(host);
  proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  createRoute({ name: "first", url: `http://127.0.0.1:${proxy.port}` });
  createRoute({ name: "second", url: `http://127.0.0.1:${proxy.port}` });
  putRule({ match: { kind: "host", pattern: host }, route: "second", strict: false });
  seen = [];
  response = {};
  printedItem = false; lastReply = null;
  const run: Runner = async (args, options) => {
    const env = options?.env ?? {};
    seen.push({ args, env });
    const proxyUrl = args[args.indexOf("--proxy") + 1]!;
    try {
      const reply = await fetch(`http://${host}/video`, { proxy: proxyUrl }); const body = await reply.text(); lastReply = { status: reply.status, body };
      const stdout = printedItem ? 'MPJSON {"id":"clip","title":"Clip","filepath":"/tmp/clip.mp4"}' : "";
      if (stdout) options?.onStdoutLine?.(stdout);
      return { code: reply.ok ? 0 : 1, stdout, stderr: reply.ok ? "" : `ERROR: HTTP ${reply.status} ${body}`, aborted: false, ...response };
    } catch (error) { return { code: 1, stdout: "", stderr: `ERROR: ${String(error)}`, aborted: false, ...response }; }
  };
  setMediaDepsForTests({ toolbox, run, sleep: async () => {} });
  registerMediaJobs();
  stopRelay = (await startRelay()).stop;
});

afterEach(async () => {
  await stopRelay?.(); stopRelay = null;
  proxy.stop(true); resetFixtureHosts(); __resetJobsForTests(); __resetRootsForTests(); resetMediaDepsForTests(); __resetEgressForTests(); __resetRelayForTests(); resetServiceWallForTests();
  rmSync(root, { recursive: true, force: true }); rmSync(jobsDir(), { recursive: true, force: true });
});

async function run(input: Record<string, unknown>): Promise<any> {
  const response = await app.request("/stack/v1/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "media.fetch", input }) });
  const body = await response.json() as any;
  if (response.status !== 202) throw new Error(`job refused: ${JSON.stringify(body)}`);
  return waitForJob(body.job.id, 5000);
}

test("media.fetch gives yt-dlp and its ffmpeg child the relay and pins a returned route", async () => {
  const first = await run({ url: `https://${host}/video`, person_initiated: true, egress: "first" });
  expect(first.state).toBe("done"); expect(first.result.route).toBe("first");
  const env = seen[0]!.env;
  const proxyUrl = seen[0]!.args[seen[0]!.args.indexOf("--proxy") + 1]!;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) expect(env[key]).toBe(proxyUrl);
  expect(env.NO_PROXY).toBe(""); expect(env.no_proxy).toBe("");
  expect(relayStats().byRoute.first?.requests).toBe(1);
  const second = await run({ url: `https://${host}/video`, person_initiated: true, egress: first.result.route });
  expect(second.state).toBe("done"); expect(second.result.route).toBe("first");
  expect(relayStats().byRoute.first?.requests).toBe(2);
  expect(relayStats().byRoute.second?.requests ?? 0).toBe(0);
  expect(seen).toHaveLength(2);
});

test("a dead selected route fails through the relay without a direct child request", async () => {
  createRoute({ name: "dead", url: "http://127.0.0.1:1" });
  const job = await run({ url: `https://${host}/video`, person_initiated: true, egress: "dead" });
  expect(job.state).toBe("failed");
  expect(seen).toHaveLength(1);
  expect(seen[0]!.args[seen[0]!.args.indexOf("--proxy") + 1]).toContain("@127.0.0.1:");
  expect(seen[0]!.env.NO_PROXY).toBe("");
  expect(lastReply?.status).toBe(503);
  expect(lastReply?.body).toContain("route");
  expect(relayStats().byRoute.direct?.requests ?? 0).toBe(0);
});

test("a child block after a downloaded item returns the item and warning without success credit", async () => {
  printedItem = true;
  response = { code: 0, stderr: "WARNING: Sign in to confirm you're not a bot" };
  const job = await run({ url: `https://${host}/video`, person_initiated: true, egress: "first" });
  expect(job.state).toBe("done");
  expect(job.result.items).toHaveLength(1);
  expect(parseFetchedItem('MPJSON {"id":"clip","title":"Clip","filepath":"/tmp/clip.mp4"}')?.id).toBe("clip");
  expect(job.result.warnings.some((warning: string) => warning.includes("asked the Stack to stop"))).toBe(true);
  expect(serviceWall().stoppedUntil("youtube", "direct")).toBeNull();
  const { getRoute } = await import("@/egress/store");
  expect(serviceWall().stoppedUntil("youtube", getRoute("first").id)).not.toBeNull();
});

test("covered block warnings stop on exit 0 and local postprocessing errors add no strike", async () => {
  const wallFile = join(dataDir, "service-wall.json");
  rmSync(wallFile, { force: true }); resetServiceWallForTests();
  response = { code: 0, stderr: "WARNING: Sign in to confirm you're not a bot" };
  const blocked = await run({ url: `https://${host}/bot`, person_initiated: true, egress: "first" });
  expect(blocked.state).toBe("failed");
  expect(serviceWall().stoppedUntil("youtube", "direct")).toBeNull();
  const firstExit = seen.length ? "first" : "direct";
  const { getRoute } = await import("@/egress/store");
  expect(serviceWall().stoppedUntil("youtube", getRoute(firstExit).id)).not.toBeNull();
  rmSync(wallFile, { force: true }); resetServiceWallForTests();
  response = { code: 1, stderr: "ERROR: Postprocessing: ffmpeg merge failed: Permission denied" };
  const local = await run({ url: `https://${host}/local-error`, person_initiated: true, egress: "first" });
  expect(local.state).toBe("failed");
  expect(serviceWall().stoppedUntil("youtube", getRoute("first").id)).toBeNull();
  rmSync(wallFile, { force: true }); resetServiceWallForTests();
});
