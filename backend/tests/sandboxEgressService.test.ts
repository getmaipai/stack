// CODE-SANDBOX-02: the sandbox service starts the egress proxy beside a machine whose adult-set allowlist is non-empty, points the machine at it,
// and reports `enforced` only when the machine's lock (direct egress blocked) is loaded and the proxy is up. No external network; fake container runner.
import { afterEach, beforeEach, expect, test } from "bun:test";
import net from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "@/app";
import { SandboxService, setSandboxServiceForTests, type ContainerRunner, type SandboxConfig } from "@/lib/sandbox";

let root: string; let work: string; let calls: string[][]; let machines: Map<string, string>; let lockOk: boolean; let networks: string[];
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
const config = (): SandboxConfig => ({ codingRoot: root, image: "maipai-sandbox:test", allowedPorts: [8790], gatewayAddress: "192.0.2.1", idleMs: 60_000, startTimeoutMs: 200, pollMs: 1, egress: { listenHost: "127.0.0.1", log: () => undefined } });
const make = () => new SandboxService(fake, config(), () => 1_000_000);
const runArgs = () => calls.find((c) => c[0] === "run")!;
const flag = (name: string) => { const args = runArgs(); const hit = args.find((a, i) => args[i - 1] === "-e" && a.startsWith(`${name}=`)); return hit?.slice(name.length + 1); };
const workloadEnv = () => Buffer.from(flag("SANDBOX_WORKLOAD_ENV") ?? "", "base64").toString().split("\0").filter(Boolean);
const listening = (port: number) => new Promise<boolean>((resolve) => { const s = net.connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); resolve(true); }); s.on("error", () => resolve(false)); });

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "sbx-egress-")); work = join(root, "person", "session", "work"); mkdirSync(work, { recursive: true }); calls = []; machines = new Map(); lockOk = true; networks = []; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); setSandboxServiceForTests(undefined); });

test("no allowlist: no proxy, no proxy variables, the lock allows only the configured ports, and the state says none", async () => {
  const info = await make().create({ id: "sess-egress1", workspace: work });
  expect(info.network).toEqual({ policy: "none", hosts: [], state: "none" });
  expect(flag("SANDBOX_ALLOW_PORTS")).toBe("8790");
  expect(workloadEnv().some((pair) => /proxy/i.test(pair))).toBe(false);
});

test("an allowlist starts a proxy on the gateway, adds only its port to the lock, points the machine at it, and says enforced", async () => {
  const service = make();
  const info = await service.create({ id: "sess-egress2", workspace: work, networkAllowlist: ["Example.com", "pypi.org"] });
  expect(info.network).toEqual({ policy: "hosts", hosts: ["example.com", "pypi.org"], state: "enforced" });
  const ports = flag("SANDBOX_ALLOW_PORTS")!.split(",").map(Number);
  expect(ports).toHaveLength(2);
  const proxyPort = ports.find((p) => p !== 8790)!;
  expect(await listening(proxyPort)).toBe(true);
  const env = workloadEnv();
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) expect(env).toContain(`${name}=http://192.0.2.1:${proxyPort}`);
  expect(env.find((pair) => pair.startsWith("NO_PROXY="))).toBeTruthy();
  expect(flag("SANDBOX_ALLOW_ADDR")).toBe("192.0.2.1");
  expect(runArgs()).not.toContain("--publish");
  await service.remove("sess-egress2");
  expect(await listening(proxyPort)).toBe(false);
});

test("stopping the machine closes its proxy; a person's own variables cannot replace the proxy variables", async () => {
  const service = make();
  await service.create({ id: "sess-egress3", workspace: work, networkAllowlist: ["example.com"], env: { HTTPS_PROXY: "http://evil.example.org:1" } });
  const port = Number(/:(\d+)$/.exec(workloadEnv().filter((p) => p.startsWith("HTTPS_PROXY=")).at(-1)!)![1]);
  expect(workloadEnv().filter((p) => p.startsWith("HTTPS_PROXY=")).at(-1)).toBe(`HTTPS_PROXY=http://192.0.2.1:${port}`);
  expect(await listening(port)).toBe(true);
  await service.stop("sess-egress3");
  expect(await listening(port)).toBe(false);
});

test("a bad entry refuses the whole create before anything starts; a lock that does not load leaves no proxy behind", async () => {
  const service = make();
  await expect(service.create({ id: "sess-egress4", workspace: work, networkAllowlist: ["*.example.com"] })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(service.create({ id: "sess-egress5", workspace: work, networkAllowlist: ["10.0.0.5"] })).rejects.toMatchObject({ code: "invalid_request" });
  expect(calls.some((c) => c[0] === "run")).toBe(false);
  lockOk = false;
  await expect(service.create({ id: "sess-egress6", workspace: work, networkAllowlist: ["example.com"] })).rejects.toMatchObject({ code: "lock_failed" });
  const port = Number(flag("SANDBOX_ALLOW_PORTS")!.split(",").find((p) => p !== "8790"));
  expect(await listening(port)).toBe(false);
});

test("the runtime report says the hosts policy is served; the route takes Home's network_allowlist field and policy hosts, and reports the state", async () => {
  const service = make(); setSandboxServiceForTests(service);
  const headers = { "content-type": "application/json", host: "127.0.0.1" };
  const send = (path: string, method: string, body?: unknown) => app.request(`http://127.0.0.1/stack/v1/sandboxes${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const runtime = await (await send("/runtime", "GET")).json() as { network_policies: string[] };
  expect(runtime.network_policies).toEqual(["none", "hosts"]);
  const viaField = await send("", "POST", { id: "sess-egress7", workspace: work, network: { policy: "none", hosts: [] }, network_allowlist: ["example.com"] });
  expect(viaField.status).toBe(201);
  expect(((await viaField.json()) as { network: unknown }).network).toEqual({ policy: "hosts", hosts: ["example.com"], state: "enforced" });
  const viaPolicy = await send("", "POST", { id: "sess-egress8", workspace: work, network: { policy: "hosts", hosts: ["pypi.org"] } });
  expect(viaPolicy.status).toBe(201);
  expect(((await viaPolicy.json()) as { network: { hosts: string[] } }).network.hosts).toEqual(["pypi.org"]);
  const empty = await send("", "POST", { id: "sess-egress9", workspace: work, network: { policy: "hosts", hosts: [] } });
  expect(empty.status).toBe(400);
  const bad = await send("", "POST", { id: "sess-egressa", workspace: work, network_allowlist: ["*.example.com"] });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toContain("exact public host name");
  for (const id of ["sess-egress7", "sess-egress8"]) await send(`/${id}`, "DELETE");
});

// Found by the real first-container check (2026-12-24): the proxy variables reached only the machine's first process, so a command run through
// exec (and the terminal sessions) had no proxy and could resolve nothing. Every exec and terminal now carries them, after the caller's own values.
const captured = (): { streamed: string[][]; spawned: string[][]; svc: SandboxService } => {
  const streamed: string[][] = []; const spawned: string[][] = [];
  const stream = async function* (args: string[]) { streamed.push(args); yield { exit: 0 } as never; };
  const spawn = ((args: string[]) => { spawned.push(args); return { stdout: (async function* () { /* ends */ })(), stdin: { write() { /* none */ } }, exited: new Promise<number>(() => undefined), kill() { /* none */ } }; }) as never;
  return { streamed, spawned, svc: new SandboxService(fake, config(), () => 1_000_000, stream as never, spawn) };
};
const envPairs = (args: string[]): string[] => args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));

test("exec in a machine with a proxy carries the proxy variables, last, so a caller's own HTTPS_PROXY never wins", async () => {
  const { streamed, svc } = captured();
  await svc.create({ id: "sess-egressb", workspace: work, networkAllowlist: ["example.com"] });
  const port = Number(flag("SANDBOX_ALLOW_PORTS")!.split(",").find((p) => p !== "8790"));
  for await (const _ of await svc.exec("sess-egressb", { argv: ["true"], env: { HTTPS_PROXY: "http://evil.example.org:1", KEEP: "1" } }, new AbortController().signal)) void _;
  const pairs = envPairs(streamed[0]!);
  expect(pairs).toContain("KEEP=1");
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) expect(pairs.filter((p) => p.startsWith(`${name}=`)).at(-1)).toBe(`${name}=http://192.0.2.1:${port}`);
  expect(pairs.find((p) => p.startsWith("no_proxy="))).toBeTruthy();
  await svc.remove("sess-egressb");
});

test("exec in a machine with no allowlist carries no proxy variables; the terminal windows carry them when there is a proxy", async () => {
  const none = captured();
  await none.svc.create({ id: "sess-egressc", workspace: work });
  for await (const _ of await none.svc.exec("sess-egressc", { argv: ["true"] }, new AbortController().signal)) void _;
  expect(envPairs(none.streamed[0]!).some((p) => /proxy/i.test(p))).toBe(false);
  const withProxy = captured();
  await withProxy.svc.create({ id: "sess-egressd", workspace: work, networkAllowlist: ["example.com"] });
  const term = await withProxy.svc.terminal("sess-egressd", { cols: 80, rows: 24 });
  expect(envPairs(withProxy.spawned[0]!).some((p) => p.startsWith("https_proxy=http://192.0.2.1:"))).toBe(true);
  term.close();
  await withProxy.svc.remove("sess-egressd");
});
