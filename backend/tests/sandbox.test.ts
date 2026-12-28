import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { MACHINE_PREFIX, SANDBOX_EXEC_WRAPPER, SANDBOX_NETWORK, SandboxError, SandboxService, clamp, machineName, setSandboxServiceForTests, type ContainerRunner, type ContainerStreamer, type ExecChunk, type SandboxConfig } from "@/lib/sandbox";

let streamed: string[][]; let streamAborted: boolean;
const fakeStream: ContainerStreamer = async function* (args, signal) {
  streamed.push(args);
  signal.addEventListener("abort", () => { streamAborted = true; });
  yield { stream: "stdout", text: "hi\n" } as ExecChunk;
  yield { stream: "stderr", text: "oops\n" } as ExecChunk;
  if (args.includes("hang")) await new Promise((resolve) => signal.addEventListener("abort", resolve));
  yield { exit: signal.aborted ? 137 : 0 } as ExecChunk;
};
let root: string; let work: string; let calls: string[][]; let machines: Map<string, string>; let lockOk: boolean; let now: number; let networks: string[];

const fake: ContainerRunner = async (args) => {
  calls.push(args);
  const [a, b] = args;
  if (a === "network" && b === "list") return { code: 0, stdout: JSON.stringify(networks.map((id) => ({ id }))), stderr: "" };
  if (a === "network" && b === "create") { networks.push(args.at(-1)!); return { code: 0, stdout: "", stderr: "" }; }
  if (a === "run") { machines.set(args[args.indexOf("--name") + 1]!, lockOk ? "running" : "stopped"); return { code: 0, stdout: "id", stderr: "" }; }
  if (a === "list") return { code: 0, stdout: JSON.stringify([...machines].map(([id, status]) => ({ status, configuration: { id } }))), stderr: "" };
  if (a === "exec") return { code: lockOk ? 0 : 1, stdout: "", stderr: "" };
  if (a === "logs") return { code: 0, stdout: lockOk ? "" : "sandbox-entry: the network lock rules did not load", stderr: "" };
  if (a === "stop") { const id = args.at(-1)!; if (machines.has(id)) machines.set(id, "stopped"); return { code: 0, stdout: "", stderr: "" }; }
  if (a === "delete") { machines.delete(args.at(-1)!); return { code: 0, stdout: "", stderr: "" }; }
  return { code: 0, stdout: "", stderr: "" };
};
const config = (): SandboxConfig => ({ codingRoot: root, image: "maipai-sandbox:test", allowedPorts: [8790], gatewayAddress: "192.0.2.1", idleMs: 60_000, startTimeoutMs: 200, pollMs: 1 });
const make = () => new SandboxService(fake, config(), () => now, fakeStream);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sbx-root-")); work = join(root, "person", "session", "work"); mkdirSync(work, { recursive: true });
  streamed = []; streamAborted = false; calls = []; machines = new Map(); lockOk = true; now = 1_000_000; networks = [];
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); setSandboxServiceForTests(undefined); });

test("a create request's gateway ports are added to the configured ones, once each, and nothing else changes", async () => {
  await make().create({ id: "sess-port01", workspace: work, gatewayPorts: [3000, 8790] });
  const run = calls.find((c) => c[0] === "run")!;
  expect(run).toContain("SANDBOX_ALLOW_PORTS=8790,3000");
});

test("the machine is started with the exact arguments: host-only network, no resolver, only NET_ADMIN added, one mount", async () => {
  const info = await make().create({ id: "sess-abc123", workspace: work });
  const run = calls.find((c) => c[0] === "run")!;
  expect(run).toEqual([
    "run", "-d", "--name", "maipai-sbx-sess-abc123", "--label", "maipai.sandbox=1",
    "--network", SANDBOX_NETWORK, "--no-dns", "--cpus", "4", "--memory", "4g", "--cap-add", "CAP_NET_ADMIN",
    "--mount", `type=bind,source=${info.workspace},target=/workspace`,
    "-e", "SANDBOX_ALLOW_ADDR=192.0.2.1", "-e", "SANDBOX_ALLOW_PORTS=8790", "maipai-sandbox:test",
  ]);
  expect(run.filter((a) => a === "--cap-add")).toHaveLength(1);
  expect(run.filter((a) => a === "--mount")).toHaveLength(1);
  expect(calls.find((c) => c[0] === "network" && c[1] === "create")).toEqual(["network", "create", "--internal", SANDBOX_NETWORK]);
  expect(info.state).toBe("running");
});

test("the person's variables are never a -e argument; one reserved variable carries them", async () => {
  await make().create({ id: "sess-env002", workspace: work, env: { PATH: "/work/bin", LD_PRELOAD: "/work/x.so", NOTE: "a b\nc" } });
  const run = calls.find((c) => c[0] === "run")!;
  const e = run.filter((_, i) => run[i - 1] === "-e");
  expect(e.some((v) => /^(PATH|LD_PRELOAD|NOTE)=/.test(v))).toBe(false);
  const carried = e.find((v) => v.startsWith("SANDBOX_WORKLOAD_ENV="))!;
  expect(Buffer.from(carried.split("=").slice(1).join("="), "base64").toString().split("\0")).toEqual(["PATH=/work/bin", "LD_PRELOAD=/work/x.so", "NOTE=a b\nc"]);
});

test("the host-only network is created once, not per sandbox", async () => {
  const service = make();
  await service.create({ id: "sess-aaa111", workspace: work });
  const other = join(root, "p2"); mkdirSync(other);
  await service.create({ id: "sess-bbb222", workspace: other });
  expect(calls.filter((c) => c[0] === "network" && c[1] === "create")).toHaveLength(1);
});

test("machine names come from the sandbox id only", () => {
  expect(machineName("sess-abc123")).toBe(`${MACHINE_PREFIX}sess-abc123`);
});

test("a lock that does not load is a typed failed start and the machine is removed", async () => {
  lockOk = false;
  const error = await make().create({ id: "sess-lock01", workspace: work }).catch((e) => e);
  expect(error).toBeInstanceOf(SandboxError);
  expect(error.code).toBe("lock_failed");
  expect(error.message).toContain("did not load");
  expect(calls.some((c) => c[0] === "delete" && c.includes("--force") && c.includes("maipai-sbx-sess-lock01"))).toBe(true);
  expect(machines.size).toBe(0);
});

test("cpus and memory default to 4 and 4 GB and are clamped", async () => {
  expect(clamp(undefined, 4, 1, 8)).toBe(4);
  expect(clamp(0, 4, 1, 8)).toBe(1);
  expect(clamp(99, 4, 1, 8)).toBe(8);
  expect(clamp(Number.NaN, 4, 1, 8)).toBe(4);
  const info = await make().create({ id: "sess-clamp1", workspace: work, cpus: 64, memory_gb: 0 });
  expect([info.cpus, info.memory_gb]).toEqual([8, 1]);
  expect(calls.find((c) => c[0] === "run")).toContain("1g");
});

test("workspace paths are rejected unless absolute, existing and inside the coding root", async () => {
  const service = make();
  const outside = mkdtempSync(join(tmpdir(), "sbx-out-"));
  const file = join(work, "a.txt"); writeFileSync(file, "x");
  symlinkSync(outside, join(root, "link"));
  const bad = ["relative/path", join(root, "missing"), file, root, outside, join(work, "..", "..", "..", ".."), join(root, "link"), `${work},target=/`];
  for (const workspace of bad) {
    const error = await service.create({ id: "sess-path01", workspace }).catch((e) => e);
    expect([workspace, error.code]).toEqual([workspace, "bad_workspace"]);
  }
  expect(calls.some((c) => c[0] === "run")).toBe(false);
  rmSync(outside, { recursive: true, force: true });
});

test("ids and variable names are checked", async () => {
  const service = make();
  expect((await service.create({ id: "Bad_ID", workspace: work }).catch((e) => e)).code).toBe("invalid_id");
  expect((await service.create({ id: "sess-env001", workspace: work, env: { SANDBOX_USER: "root" } }).catch((e) => e)).code).toBe("invalid_request");
  await service.create({ id: "sess-dup001", workspace: work });
  expect((await service.create({ id: "sess-dup001", workspace: work }).catch((e) => e)).code).toBe("exists");
});

test("a machine idle for the idle time is stopped; one that was read is not", async () => {
  const service = make();
  await service.create({ id: "sess-idle01", workspace: work });
  const other = join(root, "p2"); mkdirSync(other);
  await service.create({ id: "sess-busy01", workspace: other });
  now += 59_000;
  expect(await service.sweepIdle()).toEqual([]);
  service.get("sess-busy01");
  now += 2_000;
  expect(await service.sweepIdle()).toEqual(["sess-idle01"]);
  expect(machines.get("maipai-sbx-sess-idle01")).toBe("stopped");
  expect(service.list().find((s) => s.id === "sess-idle01")!.state).toBe("stopped");
});

test("stop and remove, and an unknown id is a plain not_found", async () => {
  const service = make();
  await service.create({ id: "sess-stop01", workspace: work });
  expect((await service.stop("sess-stop01")).state).toBe("stopped");
  await service.remove("sess-stop01");
  expect(machines.size).toBe(0);
  expect(service.list()).toEqual([]);
  expect((() => { try { service.get("sess-stop01"); } catch (e) { return e as SandboxError; } })()?.code).toBe("not_found");
});

test("a failed container stop keeps the sandbox running, throws, and the idle sweep does not list it as stopped", async () => {
  const failing: ContainerRunner = async (args, options) => args[0] === "stop" ? { code: 1, stdout: "", stderr: "busy" } : fake(args, options);
  const service = new SandboxService(failing, config(), () => now, fakeStream);
  await service.create({ id: "sess-stopfail1", workspace: work });
  expect((await service.stop("sess-stopfail1").catch((e) => e)).code).toBe("start_failed");
  expect(service.list()[0]!.state).toBe("running");
  now += 61_000;
  expect(await service.sweepIdle()).toEqual([]);
});

test("two creates with one id at once: the second is refused as exists and the first machine survives", async () => {
  const service = make();
  const [a, b] = await Promise.allSettled([service.create({ id: "sess-race001", workspace: work }), service.create({ id: "sess-race001", workspace: work })]);
  expect(a.status).toBe("fulfilled");
  expect(b.status === "rejected" && (b.reason as SandboxError).code).toBe("exists");
  expect(calls.filter((c) => c[0] === "run").length).toBe(1);
  expect(machines.get("maipai-sbx-sess-race001")).toBe("running");
  expect(service.list().length).toBe(1);
});

test("stop, delete and snapshot routes keep the service's status: a missing container system is 503, not 404 or 500", async () => {
  const down = () => { throw new SandboxError("runtime_unavailable", "The container system is not running. Start it, then try again."); };
  setSandboxServiceForTests({ get: down, stop: async () => down(), remove: async () => down(), snapshot: async () => down(), restore: async () => down() } as never);
  const headers = { "content-type": "application/json", host: "127.0.0.1" };
  const send = (path: string, method: string, body?: unknown) => app.request(`http://127.0.0.1/stack/v1/sandboxes${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  try {
    for (const res of [await send("/sess-down01/stop", "POST"), await send("/sess-down01", "DELETE"), await send("/sess-down01", "GET"), await send("/sess-down01/snapshots", "POST", {}), await send("/sess-down01/snapshots/snap1/restore", "POST")]) {
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toContain("container system");
    }
  } finally { setSandboxServiceForTests(undefined); }
});

test("the routes create, get, list, stop and delete, and refuse a bad path with 400", async () => {
  setSandboxServiceForTests(make());
  const headers = { "content-type": "application/json", host: "127.0.0.1" };
  const send = (path: string, method: string, body?: unknown) => app.request(`http://127.0.0.1/stack/v1/sandboxes${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const bad = await send("", "POST", { id: "sess-route1", workspace: "/etc" });
  expect(bad.status).toBe(400);
  expect((await send("", "POST", { id: "sess-route1", workspace: work })).status).toBe(201);
  expect((await send("/sess-route1", "GET")).status).toBe(200);
  expect(((await (await send("", "GET")).json()) as { sandboxes: unknown[] }).sandboxes).toHaveLength(1);
  expect((await send("/sess-route1/stop", "POST")).status).toBe(200);
  expect((await send("/sess-route1", "DELETE")).status).toBe(200);
  expect((await send("/sess-route1", "GET")).status).toBe(404);
});

const api = (path: string, method: string, body?: unknown, signal?: AbortSignal) => app.request(`http://127.0.0.1/stack/v1/sandboxes${path}`, { method, signal, headers: { "content-type": "application/json", host: "127.0.0.1" }, body: body ? JSON.stringify(body) : undefined });

test("exec streams ndjson lines then the exit, as the unprivileged user, env only as that process's arguments", async () => {
  setSandboxServiceForTests(make());
  await api("", "POST", { id: "sess-exec01", workspace: work });
  const res = await api("/sess-exec01/exec", "POST", { argv: ["echo", "a b"], cwd: "/workspace/sub/../src", env: { TOKEN: "s3cret" } });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/x-ndjson");
  const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  expect(lines).toEqual([{ stream: "stdout", text: "hi\n" }, { stream: "stderr", text: "oops\n" }, { exit: 0 }]);
  expect(streamed[0]).toEqual(["exec", "--user", "agent", "--workdir", "/workspace/src", "-e", "TOKEN=s3cret", "maipai-sbx-sess-exec01", "sh", "-c", SANDBOX_EXEC_WRAPPER, "sandbox-exec", expect.stringMatching(/^\/tmp\/\.exec-[0-9a-f]{16}\.pid$/), "echo", "a b"]);
  // The value is in no other container call and in no create/list record.
  expect(JSON.stringify(calls)).not.toContain("s3cret");
  expect(JSON.stringify(await (await api("/sess-exec01", "GET")).json())).not.toContain("s3cret");
});

test("exec refuses a bad command, folder or variable name before running anything", async () => {
  setSandboxServiceForTests(make());
  await api("", "POST", { id: "sess-exec02", workspace: work });
  expect((await api("/sess-exec02/exec", "POST", { argv: [] })).status).toBe(400);
  expect((await api("/sess-exec02/exec", "POST", { argv: ["ls"], cwd: "/etc" })).status).toBe(400);
  expect((await api("/sess-exec02/exec", "POST", { argv: ["ls"], cwd: "/workspace/../etc" })).status).toBe(400);
  expect((await api("/sess-exec02/exec", "POST", { argv: ["ls"], env: { SANDBOX_USER: "root" } })).status).toBe(400);
  expect((await api("/sess-nope001/exec", "POST", { argv: ["ls"] })).status).toBe(404);
  expect(streamed).toEqual([]);
});

test("exec runs nothing when the lock marker is missing or the machine is stopped", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await api("", "POST", { id: "sess-exec03", workspace: work });
  lockOk = false;
  const noLock = await api("/sess-exec03/exec", "POST", { argv: ["ls"] });
  expect(noLock.status).toBe(500);
  expect(((await noLock.json()) as { error: string }).error).toContain("lock");
  lockOk = true;
  await service.stop("sess-exec03");
  expect((await api("/sess-exec03/exec", "POST", { argv: ["ls"] })).status).toBe(409);
  expect(streamed).toEqual([]);
});

test("aborting the request reaches the streamer's signal (which kills the process group)", async () => {
  setSandboxServiceForTests(make());
  await api("", "POST", { id: "sess-exec04", workspace: work });
  const controller = new AbortController();
  const res = await api("/sess-exec04/exec", "POST", { argv: ["hang"] }, controller.signal);
  const reader = res.body!.getReader();
  await reader.read();
  controller.abort();
  await reader.read().catch(() => undefined);
  await Bun.sleep(20);
  expect(streamAborted).toBe(true);
  expect(calls.some((c) => c[0] === "exec" && c.includes("kill -KILL -- -\"$(cat /tmp/.exec-" + (streamed[0]!.at(-2)!.slice("/tmp/.exec-".length)).replace(/\.pid$/, "") + '.pid)" 2>/dev/null; rm -f ' + streamed[0]!.at(-2)!))).toBe(true);
});

test("snapshot clones the workspace, restore puts it back, and both need the lock", async () => {
  setSandboxServiceForTests(make());
  await api("", "POST", { id: "sess-snap01", workspace: work });
  mkdirSync(join(work, "src")); writeFileSync(join(work, "src", "a.txt"), "one"); writeFileSync(join(work, "b.txt"), "b");
  const made = await api("/sess-snap01/snapshots", "POST", { label: "before edit" });
  expect(made.status).toBe(201);
  const snap = (await made.json()) as { id: string; files: number };
  expect(snap.files).toBe(2);
  writeFileSync(join(work, "src", "a.txt"), "two"); writeFileSync(join(work, "extra.txt"), "x");
  const restored = await api(`/sess-snap01/snapshots/${snap.id}/restore`, "POST");
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ ok: true });
  expect(readFileSync(join(work, "src", "a.txt"), "utf8")).toBe("one");
  expect(existsSync(join(work, "extra.txt"))).toBe(false);
  expect((await api("/sess-snap01/snapshots/snap-unknown-0000/restore", "POST")).status).toBe(404);
  expect((await api("/sess-snap01/snapshots/..%2Fx/restore", "POST")).status).toBe(400);
  expect((await api("/sess-snap01/snapshots", "POST", { label: "bad;label$(x)" })).status).toBe(400);
  lockOk = false;
  expect((await api("/sess-snap01/snapshots", "POST", { label: "x" })).status).toBe(500);
  expect((await api(`/sess-snap01/snapshots/${snap.id}/restore`, "POST")).status).toBe(500);
});

// Real machine: opt-in only (STACK_REAL_SANDBOX_TESTS=1 with the container system running and the image built as maipai-sandbox:local).
const realOn = process.env.STACK_REAL_SANDBOX_TESTS === "1";
const collect = async (stream: AsyncIterable<ExecChunk>) => { const out: ExecChunk[] = []; for await (const chunk of stream) out.push(chunk); return out; };
const realService = async () => {
  const { realRunner, realStreamer, defaultConfig } = await import("@/lib/sandbox");
  return new SandboxService(realRunner, { ...defaultConfig(root), startTimeoutMs: 30_000, pollMs: 500 }, Date.now, realStreamer);
};

test.skipIf(!realOn)("real machine: exec prints and exits, abort kills the process group, snapshot and restore work", async () => {
  const service = await realService();
  await service.create({ id: "sess-real001", workspace: work });
  try {
    expect(await collect(await service.exec("sess-real001", { argv: ["sh", "-c", "echo hi; exit 3"] }, new AbortController().signal))).toEqual([{ stream: "stdout", text: "hi\n" }, { exit: 3 }]);

    // Abort: a shell and its child sleep both end (the marker file proves the command ran in the machine).
    const controller = new AbortController();
    const stream = (await service.exec("sess-real001", { argv: ["sh", "-c", "echo started; sleep 300 & sleep 301"] }, controller.signal))[Symbol.asyncIterator]();
    expect(((await stream.next()).value as { text: string }).text).toBe("started\n");
    controller.abort();
    while (!(await stream.next()).done) { /* drain to the end, as the route does */ }
    let left = "x";
    for (let i = 0; i < 20 && left.trim() !== ""; i++) { await Bun.sleep(500); left = (await collect(await service.exec("sess-real001", { argv: ["sh", "-c", "ps | grep -c '[s]leep 30' || true"] }, new AbortController().signal))).map((c) => ("text" in c ? c.text : "")).join("").trim() === "0" ? "" : "x"; }
    expect(left).toBe("");

    // Snapshot and restore through the real mount.
    writeFileSync(join(work, "a.txt"), "one");
    const snap = await service.snapshot("sess-real001", "before");
    await collect(await service.exec("sess-real001", { argv: ["sh", "-c", "echo two > /workspace/a.txt; echo x > /workspace/extra.txt"] }, new AbortController().signal));
    expect(readFileSync(join(work, "a.txt"), "utf8").trim()).toBe("two");
    await service.restore("sess-real001", snap.id);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("one");
    expect(existsSync(join(work, "extra.txt"))).toBe(false);
  } finally { await service.remove("sess-real001"); }
}, 180_000);

test.skipIf(!realOn)("real machine: a machine whose lock marker is missing refuses exec, snapshot and restore", async () => {
  const service = await realService();
  await service.create({ id: "sess-real002", workspace: work });
  try {
    const snap = await service.snapshot("sess-real002", "ok");
    const { realRunner } = await import("@/lib/sandbox");
    await realRunner(["exec", "--user", "root", machineName("sess-real002"), "rm", "-f", "/run/sandbox-lock-ok"]);
    await expect(service.exec("sess-real002", { argv: ["echo", "hi"] }, new AbortController().signal)).rejects.toMatchObject({ code: "lock_failed" });
    await expect(service.snapshot("sess-real002", "x")).rejects.toMatchObject({ code: "lock_failed" });
    await expect(service.restore("sess-real002", snap.id)).rejects.toMatchObject({ code: "lock_failed" });
  } finally { await service.remove("sess-real002"); }
}, 120_000);

test("a create starts the container system once when it is not running, then carries on", async () => {
  let started = 0;
  const runner: ContainerRunner = async (args, options) => {
    if (args[0] === "system" && args[1] === "start") { started += 1; return { code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "network" && args[1] === "list" && started === 0) return { code: 1, stdout: "", stderr: "XPC connection error" };
    return fake(args, options);
  };
  const info = await new SandboxService(runner, config(), () => now, fakeStream).create({ id: "sess-start01", workspace: work });
  expect(started).toBe(1);
  expect(info.state).toBe("running");
});

test("a create says to start the container system when starting it did not help", async () => {
  const runner: ContainerRunner = async (args) => (args[0] === "network" || args[0] === "system" ? { code: 1, stdout: "", stderr: "XPC connection error" } : { code: 0, stdout: "", stderr: "" });
  await expect(new SandboxService(runner, config(), () => now, fakeStream).create({ id: "sess-start02", workspace: work })).rejects.toMatchObject({ code: "runtime_unavailable" });
});

test("the runtime status reports the system, the image and the network, and starts nothing", async () => {
  const calls2: string[][] = [];
  const mk = (image: string, withNet: boolean, up: boolean): ContainerRunner => async (args) => {
    calls2.push(args);
    if (!up) return { code: 1, stdout: "", stderr: "XPC connection error" };
    if (args[0] === "image") return { code: 0, stdout: JSON.stringify([{ configuration: { name: `docker.io/library/${image}` } }]), stderr: "" };
    if (args[0] === "network") return { code: 0, stdout: JSON.stringify(withNet ? [{ configuration: { name: SANDBOX_NETWORK } }] : []), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  expect(await new SandboxService(mk("maipai-sandbox:test", true, true), config(), () => now, fakeStream).runtimeStatus()).toEqual({ container_system: "running", image: "maipai-sandbox:test", image_built: true, network: true, detail: "", network_policies: ["none", "hosts"] });
  expect(await new SandboxService(mk("other:1", false, true), config(), () => now, fakeStream).runtimeStatus()).toMatchObject({ container_system: "running", image_built: false, network: false });
  expect(await new SandboxService(mk("x:1", false, false), config(), () => now, fakeStream).runtimeStatus()).toMatchObject({ container_system: "stopped", image_built: false, detail: "XPC connection error" });
  expect(calls2.some((c) => c[0] === "system" || c[0] === "run")).toBe(false);
});

test("GET /stack/v1/sandboxes/runtime answers before the id route", async () => {
  const service = new SandboxService(async (args) => (args[0] === "image" ? { code: 0, stdout: "[]", stderr: "" } : { code: 0, stdout: "[]", stderr: "" }), config(), () => now, fakeStream);
  setSandboxServiceForTests(service);
  const res = await app.request("/stack/v1/sandboxes/runtime");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ container_system: "running", image_built: false });
});

test("Containerfile: a failed apk add fails the build (no `|| true` masking, explicit missing-tools check)", () => {
  const text = readFileSync(join(import.meta.dir, "..", "sandbox", "Containerfile"), "utf8");
  const run = text.split(/\n(?=[A-Z]+ )/).find((b) => b.startsWith("RUN") && b.includes("apk add"));
  expect(run).toBeDefined();
  const joined = (run as string).replace(/\\\n/g, " ");
  expect(joined).toContain("set -eu");
  const stmts = joined.replace(/^RUN /, "").split(";").map((x) => x.trim()).filter(Boolean);
  const apkAt = stmts.findIndex((x) => x.includes("apk add"));
  const checkAt = stmts.findIndex((x) => x.includes("exit 1"));
  expect(checkAt).toBeGreaterThan(apkAt);
  // Nothing from the apk statement up to the check may swallow a failure.
  for (const x of stmts.slice(apkAt, checkAt + 1)) expect(/\|\|\s*(true|:)\b|\|\|\s*:/.test(x)).toBe(false);
  // The only allowed mask is the final setuid strip (find), never joined to apk by &&.
  expect(joined).not.toMatch(/apk add[^;]*&&[^;]*\|\|\s*true/);
});

test("Containerfile pins and verifies the shared Pi agent package and installs Node 22", () => {
  const text = readFileSync(join(import.meta.dir, "..", "sandbox", "Containerfile"), "utf8");
  expect(text).toContain("nodejs");
  expect(text).toContain("22.19");
  expect(text).toContain("75e304c6a5c5fe56aa2e86969fd76b9c73aabe63.tar.gz");
  expect(text).toContain("c643de2f66a3553ffa5e2f5b2104d918dbc9df4271757cb11df2416fc666f64b");
  expect(text).toContain("/opt/maipai-code");
  expect(text).toContain("bun install --frozen-lockfile");
  expect(text).toContain("--frozen-lockfile");
  expect(text).toContain("--ignore-scripts");
  expect(text).not.toContain("opencode");
  // A stubbed bun once installed nothing and no extension could load: the build itself now proves both.
  expect(text).toContain('test "$(bun --version)" = 1.4.3');
  expect(text).toContain("test -f node_modules/jiti/package.json");
  expect(text).toContain("Failed to load extension");
  expect(text).not.toContain("npm install --global bun");
  // Pi's search tools run these; with no network in the sandbox it cannot fetch them itself.
  expect(text).toContain("ripgrep fd;");
});

test("the changes a restore would make are listed without touching anything, links are compared and not followed, .git is left out", async () => {
  const service = make(); setSandboxServiceForTests(service);
  writeFileSync(join(work, "keep.txt"), "same\n"); writeFileSync(join(work, "edit.txt"), "one\n"); writeFileSync(join(work, "gone.txt"), "g\n");
  mkdirSync(join(work, ".git")); writeFileSync(join(work, ".git", "HEAD"), "a\n"); symlinkSync("/etc/hosts", join(work, "link"));
  await service.create({ id: "sess-diff01", workspace: work });
  const snap = await service.snapshot("sess-diff01", "before");
  writeFileSync(join(work, "edit.txt"), "two\n"); rmSync(join(work, "gone.txt")); mkdirSync(join(work, "new")); writeFileSync(join(work, "new", "n.txt"), "n\n");
  writeFileSync(join(work, ".git", "HEAD"), "b\n"); rmSync(join(work, "link")); symlinkSync("/etc/passwd", join(work, "link"));
  const res = await api(`/sess-diff01/snapshots/${snap.id}/changes`, "GET");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ files: ["edit.txt", "gone.txt", "link", "new/n.txt"], count: 4 });
  expect(readFileSync(join(work, "edit.txt"), "utf8")).toBe("two\n");
  expect((await api("/sess-diff01/snapshots/snap-unknown-0000/changes", "GET")).status).toBe(404);
});

test("a session's snapshots can be erased, also after its machine is gone, and no other session's", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-erase1", workspace: work });
  const other = join(root, "p2"); mkdirSync(other);
  await service.create({ id: "sess-erase2", workspace: other });
  await service.snapshot("sess-erase1", "a"); await service.snapshot("sess-erase2", "b");
  await service.remove("sess-erase1");
  expect(existsSync(join(root, ".snapshots", "sess-erase1"))).toBe(true);
  expect((await api("/sess-erase1/snapshots", "DELETE")).status).toBe(200);
  expect(existsSync(join(root, ".snapshots", "sess-erase1"))).toBe(false);
  expect(existsSync(join(root, ".snapshots", "sess-erase2"))).toBe(true);
  expect((await api("/sess-erase1/snapshots", "DELETE")).status).toBe(200);
  expect((await api("/..%2F..%2Fx/snapshots", "DELETE")).status).toBe(400);
});
