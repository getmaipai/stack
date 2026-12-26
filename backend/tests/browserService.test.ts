// BROWSER-02c: the browser session service over a fake container system and a fake sandbox service,
// with the real relay (tokens and session listeners are what this service owns).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { BrowserService, startBrowserSweeper } from "@/lib/browserService";
import { SandboxError, type ContainerRunner, type RunResult, type SandboxService } from "@/lib/sandbox";
import { issueRelayToken, startRelay, __resetRelayForTests } from "@/egress/relay";

/** The gateway the fake hands back. On a real machine this is 192.0.2.1 on the sandbox network; a listener can only bind an address this host owns, so the tests use loopback. */
const GATEWAY = "127.0.0.1";

let calls: string[][]; let runOptions: { timeoutMs?: number } | undefined; let runResult: RunResult; let listResult: { code: number; stdout: string }; let lockFailure: { locked: boolean; message: string } | null;
let discarded: string[]; let now: number; let tokensIssued: number; let relayPort: number;
const stoppers: Array<() => Promise<void>> = [];
const originalRandomUUID = crypto.randomUUID;

const fakeRun: ContainerRunner = async (args, options) => {
  calls.push(args);
  if (args[0] === "run") { runOptions = options; return runResult; }
  if (args[0] === "list") return { ...listResult, stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};

/** Only ensureNetwork, waitForLock and discard matter here; the rest of the shape is cast away. */
const makeSandbox = (): SandboxService => ({
  ensureNetwork: async () => GATEWAY,
  waitForLock: async () => lockFailure,
  discard: async (machine: string) => { discarded.push(machine); },
  machineState: async () => "running",
} as unknown as SandboxService);

const make = () => new BrowserService(makeSandbox(), fakeRun, { image: "maipai-browser:test", idleMs: 60_000, now: () => now });

const envValue = (args: string[], name: string): string => (args.find((arg) => arg.startsWith(`${name}=`)) ?? "").slice(name.length + 1);
const flagValue = (args: string[], flag: string): string => args[args.indexOf(flag) + 1] ?? "";
const allowPortsOf = (args: string[]): number[] => envValue(args, "SANDBOX_ALLOW_PORTS").split(",").map(Number);

/** One proxied request, answered with its reply. Port 1 answers nothing, so an accepted token ends in 502, never 407. */
function probe(port: number, password: string, host = "127.0.0.1"): Promise<string> {
  return new Promise((resolve) => {
    const auth = Buffer.from(`:${password}`).toString("base64");
    let settled = false;
    const settle = (text: string): void => { if (!settled) { settled = true; resolve(text === "" ? "refused" : text); } };
    const socket = createConnection({ host, port }, () => {
      socket.write(`GET http://127.0.0.1:1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`);
    });
    let text = "";
    socket.on("data", (chunk: Buffer) => { text += chunk.toString("latin1"); });
    socket.on("close", () => settle(text));
    socket.on("error", () => { socket.destroy(); settle(text); });
    setTimeout(() => { socket.destroy(); settle(text); }, 1500);
  });
}

beforeEach(async () => {
  calls = []; runOptions = undefined; discarded = []; lockFailure = null; now = 1_000_000; tokensIssued = 0;
  runResult = { code: 0, stdout: "abc123", stderr: "" };
  listResult = { code: 0, stdout: "[]" };
  // A known token per issue, so a test can hand the same password back to the relay after the service let it go.
  crypto.randomUUID = (() => `tok-${(++tokensIssued).toString().padStart(3, "0")}-a5f0-4c11-00000000000${tokensIssued}`) as unknown as typeof crypto.randomUUID;
  const relay = await startRelay({ allowPrivate: true });
  relayPort = relay.port;
  stoppers.push(relay.stop);
  await Promise.resolve();
});

afterEach(async () => {
  while (stoppers.length > 0) await stoppers.pop()!();
  crypto.randomUUID = originalRandomUUID;
  __resetRelayForTests();
});

test("a start makes one machine, one strict token and one session listener", async () => {
  const service = make();
  const info = await service.start({ id: "brw-one001" });
  const stamp = new Date(now).toISOString();
  expect(info).toEqual({ id: "brw-one001", machine: "maipai-brw-brw-one001", state: "running", egress: null, memory_gb: 2, created_at: stamp, last_active_at: stamp });
  const run = calls.find((args) => args[0] === "run")!;
  const listenerPort = allowPortsOf(run)[0]!;
  expect(run.slice(0, 2)).toEqual(["run", "-d"]);
  expect(flagValue(run, "--name")).toBe("maipai-brw-brw-one001");
  expect(run).toContain("maipai.browser=1");
  expect(envValue(run, "SANDBOX_ALLOW_ADDR")).toBe(GATEWAY);
  expect(allowPortsOf(run)).toEqual([listenerPort]);
  expect(run.filter((arg) => arg === "--mount")).toHaveLength(0);
  expect(run.at(-1)).toBe("maipai-browser:test");
  expect(runOptions).toEqual({ timeoutMs: 120_000 });
  // Defaults, then the clamps.
  expect([flagValue(run, "--cpus"), flagValue(run, "--memory")]).toEqual(["2", "2g"]);
  const pushed = await service.start({ id: "brw-two001", cpus: 99, memoryGb: 0 });
  const pushedRun = calls.filter((args) => args[0] === "run")[1]!;
  expect([pushed.memory_gb, flagValue(pushedRun, "--cpus"), flagValue(pushedRun, "--memory")]).toEqual([1, "4", "1g"]);
  // Chromium's proxy line: the gateway, this session's listener, and the strict token as its password.
  const proxy = service.proxyFor("brw-one001");
  expect(proxy).toEqual({ host: GATEWAY, port: listenerPort, password: expect.stringMatching(/^tok-/) });
  expect(await probe(listenerPort, proxy.password)).toContain("502");
  expect(await probe(listenerPort, "not-our-token")).toContain("407");
  // The token is strict: while it is the only live token, no other program may ride on it.
  expect(await probe(relayPort, "rewritten-by-a-program")).toContain("407");
  const loose = issueRelayToken({ purpose: "media.fetch" });
  expect(await probe(relayPort, new URL(loose.proxyUrl).password)).not.toContain("407");
  expect(service.list().map((session) => session.id)).toEqual(["brw-one001", "brw-two001"]);
});

test("the route a session was given rides on its token and its record", async () => {
  const service = make();
  const info = await service.start({ id: "brw-route01", egress: "home-proxy" });
  expect(info.egress).toBe("home-proxy");
  expect(service.get("brw-route01").egress).toBe("home-proxy");
  // The exact token is served, and it carries the route: the relay asks for a route this Stack does not have.
  const proxy = service.proxyFor("brw-route01");
  const reply = await probe(proxy.port, proxy.password);
  expect(reply).toContain("403");
  expect(reply).not.toContain("407");
  expect(reply).toContain("home-proxy");
});

test("a second start with the same id is refused and leaves the first session alone", async () => {
  const service = make();
  await service.start({ id: "brw-dup001" });
  const error = await service.start({ id: "brw-dup001" }).catch((e) => e);
  expect(error).toBeInstanceOf(SandboxError);
  expect((error as SandboxError).code).toBe("exists");
  expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);
  expect(discarded).toEqual([]);
  const proxy = service.proxyFor("brw-dup001");
  expect(await probe(proxy.port, proxy.password)).toContain("502");
});

test("a machine that does not start leaves no token, no listener and no machine behind", async () => {
  runResult = { code: 127, stdout: "", stderr: "container: image not found: maipai-browser:test" };
  const service = make();
  const error = await service.start({ id: "brw-fail001" }).catch((e) => e);
  expect((error as SandboxError).code).toBe("start_failed");
  const message = (error as SandboxError).message;
  expect(message).toContain("image not found");
  expect(message).toContain("browser image is built");
  expect(discarded).toEqual(["maipai-brw-brw-fail001"]);
  expect(service.list()).toEqual([]);
  const listenerPort = allowPortsOf(calls.find((args) => args[0] === "run")!)[0]!;
  expect(await probe(listenerPort, "tok-001-a5f0-4c11-000000000001")).toBe("refused");
  expect(await probe(relayPort, "tok-001-a5f0-4c11-000000000001")).toContain("407");
});

test("a start whose stderr is empty still says what happened", async () => {
  runResult = { code: 1, stdout: "", stderr: "" };
  const error = await make().start({ id: "brw-quiet1" }).catch((e) => e);
  expect((error as SandboxError).message).toContain("(no message)");
});

test("a lock that did not load is a lock_failed, and a machine that stopped is a start_failed", async () => {
  lockFailure = { locked: true, message: "The browser machine's network lock did not load." };
  const locked = await make().start({ id: "brw-lock001" }).catch((e) => e);
  expect((locked as SandboxError).code).toBe("lock_failed");
  expect((locked as SandboxError).message).toContain("did not load");
  expect(discarded).toEqual(["maipai-brw-brw-lock001"]);
  expect(await probe(relayPort, "tok-001-a5f0-4c11-000000000001")).toContain("407");

  lockFailure = { locked: false, message: "The browser machine stopped right after it started." };
  const stopped = await make().start({ id: "brw-lock002" }).catch((e) => e);
  expect((stopped as SandboxError).code).toBe("start_failed");
  expect(discarded).toEqual(["maipai-brw-brw-lock001", "maipai-brw-brw-lock002"]);
});

test("stop revokes the token, closes the listener, removes the machine and forgets the session", async () => {
  const service = make();
  await service.start({ id: "brw-stop001" });
  const proxy = service.proxyFor("brw-stop001");
  expect(await probe(proxy.port, proxy.password)).toContain("502");
  await service.stop("brw-stop001");
  expect(service.list()).toEqual([]);
  expect(() => service.get("brw-stop001")).toThrow(SandboxError);
  expect(() => service.proxyFor("brw-stop001")).toThrow(/No browser session has this id/);
  expect(discarded).toEqual(["maipai-brw-brw-stop001"]);
  expect(await probe(proxy.port, proxy.password)).toBe("refused");
  expect(await probe(relayPort, proxy.password)).toContain("407");
});

test("sweepOrphans removes every untracked browser machine and nothing else", async () => {
  const service = make();
  await service.start({ id: "brw-live0001" });
  listResult = {
    code: 0,
    stdout: JSON.stringify([
      { configuration: { id: "maipai-brw-brw-live0001" } },
      { configuration: { id: "maipai-brw-old-one" } },
      { id: "maipai-brw-old-two" },
      { configuration: { id: "maipai-sbx-work-one" } },
      { configuration: { id: "some-other-machine" } },
    ]),
  };
  expect(await service.sweepOrphans()).toEqual(["maipai-brw-old-one", "maipai-brw-old-two"]);
  expect(discarded).toEqual(["maipai-brw-old-one", "maipai-brw-old-two"]);
  expect(service.list()).toHaveLength(1);
  listResult = { code: 0, stdout: "container: not json {" };
  expect(await service.sweepOrphans()).toEqual([]);
  listResult = { code: 1, stdout: "" };
  expect(await service.sweepOrphans()).toEqual([]);
  expect(discarded).toEqual(["maipai-brw-old-one", "maipai-brw-old-two"]);
});

test("closeIdle closes the sessions nobody touched and keeps the ones that were read", async () => {
  const service = make();
  await service.start({ id: "brw-idle001" });
  await service.start({ id: "brw-busy001" });
  now += 59_000;
  expect(await service.closeIdle()).toEqual([]);
  service.get("brw-busy001");
  now += 2_000;
  expect(await service.closeIdle()).toEqual(["brw-idle001"]);
  expect(service.list().map((session) => session.id)).toEqual(["brw-busy001"]);
  expect(discarded).toEqual(["maipai-brw-brw-idle001"]);
  service.touch("brw-busy001");
  now += 61_000;
  expect(await service.closeIdle()).toEqual(["brw-busy001"]);
  expect(service.list()).toEqual([]);
});

test("an unknown id is a plain not_found", () => {
  const service = make();
  for (const call of [() => service.get("brw-none001"), () => service.touch("brw-none001"), () => service.proxyFor("brw-none001")]) {
    const error = (() => { try { call(); return undefined; } catch (e) { return e as SandboxError; } })();
    expect(error).toBeInstanceOf(SandboxError);
    expect(error!.code).toBe("not_found");
    expect(error!.status).toBe(404);
  }
  expect(service.list()).toEqual([]);
});

test("the sweeper never closes idle sessions itself, because the hub reaper owns that", async () => {
  let closed = 0;
  const fake = { sweepOrphans: async () => [], prepareImage: async () => undefined, closeIdle: async () => { closed += 1; return []; } } as unknown as BrowserService;
  const stop = startBrowserSweeper(fake, () => true, 5);
  await new Promise((resolve) => setTimeout(resolve, 40));
  stop();
  expect(closed).toBe(0);
});
