// SERVICE-WALL-01: the one household limiter. Every host here ends in .invalid and is reached only through a fake
// proxy on this computer, so nothing can leave the machine. Real host names appear only in pure function calls.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection } from "node:net";
import net from "node:net";
import { db } from "@/db";
import { egressRoutes as routeTable, egressRules as ruleTable } from "@/db/schema";
import { createRoute, __resetEgressForTests } from "@/egress/store";
import { egressFetch } from "@/egress/door";
import { issueRelayToken, startRelay, __resetRelayForTests } from "@/egress/relay";
import { addFixtureHost, classifyHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { limits } from "@/egress/serviceWall/record";
import { resetServiceWallForTests, ServiceWall, serviceWall } from "@/egress/serviceWall/wall";
import { fetchArgs, FetchInput } from "@/media/commands";
import { startSandboxProxy } from "@/lib/sandboxEgressProxy";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "@/lib/fs";
import { dataDir } from "@/lib/paths";
import { classifyPlayerStatus } from "@/youtube/errors";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOUR = 60 * 60_000;
const stateFile = join(dataDir, "service-wall.json");
const API = "http://yt.fixture.invalid";

let hits: string[] = [];
let proxy: ReturnType<typeof Bun.serve>;
const scratch: string[] = [];
let stopRelay: (() => Promise<void>) | null = null;
const freshFile = (): string => { const dir = mkdtempSync(join(tmpdir(), "service-wall-")); scratch.push(dir); return join(dir, "wall.json"); };

test("age gates and private videos are not sign-in block signals", () => {
  expect(classifyPlayerStatus("LOGIN_REQUIRED", "Sign in to confirm your age")).toBe("age");
  expect(classifyPlayerStatus("LOGIN_REQUIRED", "This video is private")).toBe("gone");
  expect(classifyPlayerStatus("LOGIN_REQUIRED", "Sign in to confirm you're not a bot")).toBe("bot_check");
});

function clear(): void {
  db.delete(ruleTable).run();
  db.delete(routeTable).run();
  __resetEgressForTests();
  resetServiceWallForTests();
  if (existsSync(stateFile)) rmSync(stateFile, { force: true });
}

beforeEach(() => {
  clear();
  hits = [];
  addFixtureHost("yt.fixture.invalid");
  addFixtureHost("img.fixture.invalid", "youtube", "image");
  addFixtureHost("video.fixture.invalid", "youtube", "stream");
  addFixtureHost("skip.fixture.invalid", "sponsorblock");
  // One fake proxy stands for every site: the path says what it answers.
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits.push(req.url);
      const url = new URL(req.url);
      const status = Number(url.pathname.slice(1)) || 200;
      if (url.pathname === "/captcha") return new Response(null, { status: 302, headers: { location: "http://www.fixture.invalid/sorry/index" } });
      if (url.pathname === "/signin") return new Response(null, { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin" } });
      return new Response("ok", { status });
    },
  });
  createRoute({ name: "first", url: `http://127.0.0.1:${proxy.port}` });
  createRoute({ name: "second", url: `http://127.0.0.1:${proxy.port}` });
});

afterEach(async () => {
  await stopRelay?.();
  stopRelay = null;
  __resetRelayForTests();
  proxy.stop(true);
  resetFixtureHosts();
  clear();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string, egress = "first", background = false, base = API): Promise<number> => {
  const response = await egressFetch("media.fetch", `${base}${path}`, { egress, background });
  await response.text();
  return response.status;
};
const code = async (work: Promise<unknown>): Promise<string> => work.then(() => "sent", (error: { code?: string }) => error.code ?? "other");

describe("the door", () => {
  test("a 429 stops that exit for the whole block, another exit still runs, and it ends by the clock alone", async () => {
    await get("/429");
    expect(await code(get("/200"))).toBe("service_stopped");
    expect(hits).toHaveLength(1);
    expect(await get("/200", "second")).toBe(200);
    // Nothing moved the stopped request to the other exit by itself.
    expect(await code(get("/200"))).toBe("service_stopped");
    let now = Date.now() + limits.block_hours * HOUR - 60_000;
    const later = new ServiceWall({ file: stateFile, now: () => now });
    const route = (await import("@/egress/store")).getRoute("first").id;
    expect(later.stoppedUntil("youtube", route)).not.toBeNull();
    now += 2 * 60_000;
    expect(later.stoppedUntil("youtube", route)).toBeNull();
  });

  test("a fresh 403 stops the exit; one on an expired address does not", async () => {
    await get(`/403?expire=${Math.floor(Date.now() / 1000) - 60}`);
    expect(await get("/200")).toBe(200);
    await get(`/403?expire=${Math.floor(Date.now() / 1000) + 600}`);
    expect(await code(get("/200"))).toBe("service_stopped");
  });

  test("three failures in a row stop the exit, and nothing retries", async () => {
    await get("/500");
    await get("/500");
    await get("/200");
    await get("/500");
    await get("/500");
    await get("/500");
    expect(hits).toHaveLength(6);
    expect(await code(get("/200"))).toBe("service_stopped");
  });

  test("a captcha or sign-in redirect is not followed", async () => {
    expect(await code(get("/captcha"))).toBe("service_stopped");
    expect(await code(get("/signin", "second"))).toBe("service_stopped");
    expect(hits).toHaveLength(2);
    expect(await code(get("/200", "second"))).toBe("service_stopped");
  });

  test("background requests go one at a time", async () => {
    const first = await egressFetch("media.fetch", `${API}/200`, { egress: "first" });
    let second = false;
    const waiting = get("/200", "first", true).then(() => { second = true; });
    await Bun.sleep(50);
    expect(second).toBe(false);
    expect(hits).toHaveLength(1);
    // A person is not held up behind it.
    expect(await get("/200")).toBe(200);
    await first.text();
    await waiting;
    expect(hits).toHaveLength(3);
  });

  test("pictures and video are refused to background work", async () => {
    expect(await code(get("/200", "first", true, "http://img.fixture.invalid"))).toBe("service_cap");
    expect(await code(get("/200", "first", true, "http://video.fixture.invalid"))).toBe("service_cap");
    expect(hits).toHaveLength(0);
  });
});

describe("the caps and the saved state", () => {
  const ask = (wall: ServiceWall, host: string, background: boolean, exit = "direct") => wall.begin({ host, purpose: "media.fetch", exit, background }).then((ticket) => ticket?.release());

  test("the household cap is shared across exits and services, and background runs out first", async () => {
    const wall = new ServiceWall({ file: freshFile() });
    for (let i = 0; i < limits.daily_cap_background; i += 1) await ask(wall, "yt.fixture.invalid", true);
    expect(await code(ask(wall, "yt.fixture.invalid", true, "other"))).toBe("service_cap");
    for (let i = limits.daily_cap_background; i < limits.daily_cap_household; i += 1) await ask(wall, i % 2 ? "yt.fixture.invalid" : "skip.fixture.invalid", false, i % 4 < 2 ? "direct" : "other");
    expect(await code(ask(wall, "yt.fixture.invalid", false, "other"))).toBe("service_cap");
    // Pictures and video have their own caps.
    await ask(wall, "img.fixture.invalid", false);
    await ask(wall, "video.fixture.invalid", false);
  }, 60_000);

  test("a restart keeps the stop and the count, and the window rolls", async () => {
    const file = freshFile();
    let now = Date.now();
    const first = new ServiceWall({ file, now: () => now });
    for (let i = 0; i < limits.daily_cap_background; i += 1) await ask(first, "yt.fixture.invalid", true);
    first.reportBlock("sponsorblock", "direct", "http_429");
    const second = new ServiceWall({ file, now: () => now });
    expect(await code(ask(second, "yt.fixture.invalid", true))).toBe("service_cap");
    expect(await code(ask(second, "skip.fixture.invalid", false))).toBe("service_stopped");
    now += 25 * HOUR;
    await ask(second, "yt.fixture.invalid", true);
  }, 60_000);

  test("a state file that cannot be read stops every exit", async () => {
    const file = freshFile();
    writeFileSync(file, "not json");
    expect(await code(ask(new ServiceWall({ file }), "yt.fixture.invalid", false, "any"))).toBe("service_stopped");
    expect(await code(ask(new ServiceWall({ file }), "skip.fixture.invalid", false))).toBe("service_stopped");
  });
});

describe("child programs and sandboxes", () => {
  function talk(port: number, request: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port }, () => socket.write(request));
      let seen = "";
      socket.on("data", (data) => { seen += data.toString("latin1"); if (seen.includes("\r\n\r\n")) { socket.end(); resolve(seen); } });
      socket.on("error", reject);
      socket.on("close", () => resolve(seen));
    });
  }

  test("the relay counts, reads a plain reply, and refuses a stopped exit", async () => {
    stopRelay = (await startRelay({ allowPrivate: true })).stop;
    const token = issueRelayToken({ purpose: "media.fetch", egress: "first", background: false });
    const login = new URL(token.proxyUrl);
    const auth = Buffer.from(`${login.username}:${login.password}`).toString("base64");
    const request = (path: string) => talk(Number(login.port), `GET ${API}${path} HTTP/1.1\r\nHost: yt.fixture.invalid\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`);
    expect(await request("/429")).toStartWith("HTTP/1.1 429");
    expect(await request("/200")).toStartWith("HTTP/1.1 403");
    expect(hits).toHaveLength(1);
    expect(token.covered()).toEqual(["youtube"]);
    expect(token.refusal()).not.toBeNull();
    // The stop the relay saw holds at the door too.
    expect(await code(get("/200"))).toBe("service_stopped");
    token.revoke();
  });

  test("a code sandbox cannot reach a covered host, even one it was allowed", async () => {
    const connects: string[] = [];
    const sandbox = await startSandboxProxy({
      hostname: "127.0.0.1", port: 0, hosts: ["yt.fixture.invalid"], log: () => undefined,
      resolve: async () => ["203.0.113.5"],
      connect: async (ip) => { connects.push(ip); return net.connect(Number(proxy.port), "127.0.0.1"); },
    });
    expect(await talk(sandbox.port, `GET ${API}/200 HTTP/1.1\r\nHost: yt.fixture.invalid\r\n\r\n`)).toStartWith("HTTP/1.1 403");
    expect(connects).toHaveLength(0);
    await sandbox.stop();
  });
});

describe("pure checks on real host names (no request is made)", () => {
  test("covered hosts", () => {
    resetFixtureHosts();
    expect(classifyHost("WWW.YouTube.COM.")).toEqual({ group: "youtube", kind: "api" });
    expect(classifyHost("r1.googlevideo.com")?.kind).toBe("stream");
    expect(classifyHost("i.ytimg.com")?.kind).toBe("image");
    expect(classifyHost("jnn-pa.googleapis.com")?.group).toBe("youtube");
    expect(classifyHost("accounts.google.com", "browser.session")).toBeNull();
    expect(classifyHost("www.google.com")).toBeNull();
    expect(classifyHost("www.google.com", "youtube")?.group).toBe("youtube");
    expect(classifyHost("sponsor.ajay.app")?.group).toBe("sponsorblock");
    expect(classifyHost("dearrow-thumb.ajay.app")?.kind).toBe("image");
    expect(classifyHost("returnyoutubedislikeapi.com")?.group).toBe("dislikes");
    expect(classifyHost("notyoutube.com")).toBeNull();
  });

  test("the download program gets no retry for a covered address", () => {
    const args = fetchArgs(FetchInput.parse({ url: "https://youtube.com/watch?v=x", kind: "video" }), { ytDlp: "yt-dlp", nodeRuntime: "/pinned/node", ffmpegDir: ".", outputDir: ".", archiveFile: null, cookiesFile: null });
    for (const flag of ["--retries", "--fragment-retries", "--extractor-retries"]) expect(args[args.indexOf(flag) + 1]).toBe("0");
  });

  test("the shared wall persists in the Stack data folder", () => {
    serviceWall().reportBlock("youtube", "direct", "bot_check");
    expect(existsSync(stateFile)).toBe(true);
  });
});

describe("the relay's connections", () => {
  test("one plain connection carries one request, and a new stop closes what is open", async () => {
    stopRelay = (await startRelay({ allowPrivate: true })).stop;
    const token = issueRelayToken({ purpose: "media.fetch", egress: "first", background: false });
    const login = new URL(token.proxyUrl);
    const auth = Buffer.from(`${login.username}:${login.password}`).toString("base64");
    const request = `GET ${API}/200 HTTP/1.1\r\nHost: yt.fixture.invalid\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`;
    const socket = createConnection({ host: "127.0.0.1", port: Number(login.port) }, () => socket.write(request));
    // Either end may reset the connection; only the close matters here.
    socket.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    await once(socket, "data");
    if (!socket.destroyed) socket.write(request);
    await Bun.sleep(100);
    expect(hits).toHaveLength(1);
    const route = (await import("@/egress/store")).getRoute("first").id;
    serviceWall().reportBlock("youtube", route, "bot_check");
    await closed;
    token.revoke();
  });
});
