// T5: the agent window attaches Pi in its own tmux session; POST supplies models.json before attaching; DELETE removes it. While
// the agent window is live, a Pi exec is refused. The shell window stays exactly as T1 built it. Driven through fake container tools.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveOptions } from "@/daemon";
import { app } from "@/app";
import { AGENT_CONFIG_PATH, AGENT_SESSION, MACHINE_PREFIX, SANDBOX_EXEC_WRAPPER, SandboxService, setSandboxServiceForTests, type ContainerRunner, type ExecChunk, type ProcessSpawner, type SandboxConfig, type SpawnedProcess } from "@/lib/sandbox";
import { homeViewToken } from "@/lib/adultView";

let root: string; let work: string; let calls: string[][]; let machines: Map<string, string>; let lockOk: boolean; let now: number; let networks: string[];

let streamedArgs: string[][] = [];
const fakeStream: import("@/lib/sandbox").ContainerStreamer = async function* (args): AsyncGenerator<ExecChunk> {
  streamedArgs.push(args);
  yield { stream: "stdout", text: "hi\n" } as ExecChunk;
  yield { exit: 0 } as ExecChunk;
};

const piped: string[] = [];
const fake: ContainerRunner = async (args, options) => {
  calls.push(args);
  // `container exec` reads stdin only with --interactive, so data counts as delivered only then.
  if (options?.input !== undefined && args.includes("--interactive")) piped.push(String(options.input));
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

interface FakeProc extends SpawnedProcess { written: Uint8Array[]; killed: boolean; push(text: string): void; stop(code?: number): void }
let procs: FakeProc[]; let spawnArgs: string[][];
const fakeSpawner: ProcessSpawner = (args) => {
  spawnArgs.push(args);
  const written: Uint8Array[] = [];
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
  const encoder = new TextEncoder();
  const proc: FakeProc = {
    written,
    killed: false,
    stdin: { write: (data) => { written.push(data); }, end: () => undefined },
    stdout: (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (done) return;
        await new Promise<void>((resolve) => { wake = resolve; if (queue.length || done) resolve(); });
      }
    })(),
    kill: () => { proc.killed = true; done = true; resolveExited(0); wake?.(); },
    exited,
    push: (text) => { queue.push(encoder.encode(text)); wake?.(); },
    stop: (code = 0) => { done = true; resolveExited(code); wake?.(); },
  };
  procs.push(proc);
  return proc;
};
const make = () => new SandboxService(fake, config(), () => now, fakeStream, fakeSpawner);

const servers: Array<{ stop(force?: boolean): void }> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sbx-agent-")); work = join(root, "person", "session", "work"); mkdirSync(work, { recursive: true });
  calls = []; machines = new Map(); lockOk = true; now = 1_000_000; networks = []; procs = []; spawnArgs = []; streamedArgs = [];
});
afterEach(async () => { for (const s of servers.splice(0)) s.stop(true); setSandboxServiceForTests(undefined); rmSync(root, { recursive: true, force: true }); });

const settle = () => new Promise((resolve) => setTimeout(resolve, 120));
const bytesOf = async (data: unknown): Promise<Uint8Array> => {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(await (data as Blob).arrayBuffer());
};

const api = (path: string, method: string, body?: unknown) => app.request(`http://127.0.0.1/stack/v1/sandboxes${path}`, { method, headers: { "content-type": "application/json", host: "127.0.0.1", "x-maipai-home-token": homeViewToken() }, body: body === undefined ? undefined : JSON.stringify(body) });

async function open(id: string, query = "") {
  const stack = Bun.serve({ ...serveOptions(), port: 0 });
  servers.push(stack);
  const socket = new WebSocket(`ws://127.0.0.1:${stack.port}/stack/v1/sandboxes/${id}/terminal${query}`, { headers: { "x-maipai-home-token": homeViewToken() } } as never);
  const frames: Array<{ binary: boolean; data: Uint8Array }> = [];
  socket.onmessage = (event) => { void bytesOf(event.data).then((data) => { frames.push({ binary: typeof event.data !== "string", data }); }); };
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("socket did not open")); });
  return { socket, frames };
}

test("the default window is the plain shell, unchanged", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw01", workspace: work });
  const { socket } = await open("sess-agw01");
  await settle();
  expect(spawnArgs[0]).toEqual(["exec", "--interactive", "--tty", "--user", "agent", "--workdir", "/workspace", `${MACHINE_PREFIX}sess-agw01`, "tmux", "-u", "new-session", "-A", "-s", "maipai-term", ";", "set-option", "-g", "status", "off"]);
  expect(service.get("sess-agw01").driver).toBe("agent");
  socket.close();
});

test("window=agent attaches Pi with only the approved extensions", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw02", workspace: work });
  const posted = await api("/sess-agw02/agent-window", "POST", { config: '{"provider":{"maipai":{"options":{"apiKey":"sk-attach-1"}}}}' });
  expect(posted.status).toBe(201);
  const { socket } = await open("sess-agw02", "?window=agent");
  await settle();
  // The config was piped into a memory-backed path readable only by agent, mode 0600, never as an argument.
  expect(calls.some((c) => c.join(" ").includes(AGENT_CONFIG_PATH) && c.join(" ").includes("chmod 0600"))).toBe(true);
  expect(piped).toContain('{"provider":{"maipai":{"options":{"apiKey":"sk-attach-1"}}}}');
  expect(JSON.stringify(calls)).not.toContain("sk-attach-1");
  // The attach starts tmux on its own session; the config travels by name, so no key rides an argument.
  const launch = spawnArgs[0]!;
  expect(launch).toContain(AGENT_SESSION);
  expect(launch).toContain("PI_CODING_AGENT_DIR=/dev/shm/maipai-agent");
  // Without this the approval guard is off and the terminal would run writes and commands unasked.
  expect(launch).toContain('MAIPAI_APPROVAL={"mode":"ask","interactive":true,"allowWrites":false,"allowCommands":false,"grants":[]}');
  for (const flag of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files"]) expect(launch).toContain(flag);
  expect(launch).toContain("/opt/maipai-code/extensions/guards.mjs");
  expect(launch).toContain("/opt/maipai-code/extensions/approval.mjs");
  expect(launch).toContain("/opt/maipai-code/extensions/todo.mjs");
  expect(launch).toContain("/opt/maipai-code/extensions/subagent.mjs");
  expect(JSON.stringify(launch)).not.toContain("sk-attach-1");
  socket.close();
});

test("the agent window follows the session's mode, and an unknown mode is refused", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw10", workspace: work });
  expect((await api("/sess-agw10/agent-window", "POST", { config: "{}", mode: "root" })).status).toBe(400);
  expect((await api("/sess-agw10/agent-window", "POST", { config: "{}", mode: "plan" })).status).toBe(201);
  const { socket } = await open("sess-agw10", "?window=agent");
  await settle();
  expect(spawnArgs.at(-1)!.join(" ")).toContain('"mode":"plan","interactive":true,"allowWrites":false');
  socket.close();
});

test("the driver lock: while the agent window lives, Pi exec is refused with 409", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw03", workspace: work });
  await api("/sess-agw03/agent-window", "POST", { config: '{"limit":{"context":131072}}' });
  const { socket } = await open("sess-agw03", "?window=agent");
  await settle();
  expect(service.get("sess-agw03").driver).toBe("person");
  const info = (await (await api("/sess-agw03", "GET")).json()) as { driver: string };
  expect(info.driver).toBe("person");
  const refused = await api("/sess-agw03/exec", "POST", { argv: ["pi", "hello"] });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain("agent is open in Terminal");
  socket.close();
  await settle();
  // Once the window ends the lock lifts and the sandbox reads agent again.
  expect(service.get("sess-agw03").driver).toBe("agent");
  const allowed = await api("/sess-agw03/exec", "POST", { argv: ["pi", "hello"] });
  expect(allowed.status).toBe(200);
});

test("closing the agent window ends the agent's tmux session before the lock is released", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw09", workspace: work });
  await service.setAgentWindow("sess-agw09", "{}");
  const term = await service.terminal("sess-agw09", { cols: 80, rows: 24 }, "agent");
  expect(spawnArgs.at(-1)!.join(" ")).toContain("new-session -A -s maipai-agent -e PI_CODING_AGENT_DIR=");
  expect(spawnArgs.at(-1)).toContain("pi");
  const launch = spawnArgs.at(-1)!;
  // Pi's own flags follow the binary: a stray "-e" there would take the next "-e" as an extension path.
  expect(launch.slice(launch.indexOf("pi") + 1, launch.indexOf("pi") + 3)).toEqual(["-e", "/opt/maipai-code/extensions/guards.mjs"]);
  term.close();
  await Bun.sleep(20);
  expect(calls).toContainEqual(["exec", "--user", "agent", `${MACHINE_PREFIX}sess-agw09`, "tmux", "kill-session", "-t", "maipai-agent"]);
  expect(service.get("sess-agw09").driver).toBe("agent");
});

test("the config file is removed when the agent window's process ends", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw04", workspace: work });
  await api("/sess-agw04/agent-window", "POST", { config: '{"theme":"dark"}' });
  const { socket } = await open("sess-agw04", "?window=agent");
  await settle();
  procs[0]!.stop(0); // the attach process ends, which ends the agent's process inside the machine
  await settle();
  expect(procs[0]!.killed || procs[0]!.exited).toBeTruthy();
  expect(calls.some((c) => c[0] === "exec" && c.includes("rm") && c.includes("-f") && c.includes(AGENT_CONFIG_PATH))).toBe(true);
  socket.close();
});

test("DELETE /agent-window removes the config now, and an unknown id is a 404", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw05", workspace: work });
  expect((await api("/sess-agw05/agent-window", "POST", { config: "{}" })).status).toBe(201);
  const deleted = await api("/sess-agw05/agent-window", "DELETE");
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ ok: true });
  expect(calls.some((c) => c[0] === "exec" && c.includes("rm") && c.includes(AGENT_CONFIG_PATH))).toBe(true);
  expect((await api("/sess-nope001/agent-window", "DELETE")).status).toBe(404);
  expect((await api("/sess-nope001/agent-window", "POST", { config: "{}" })).status).toBe(404);
});

test("a bad or missing config field is refused with a message that says what to send", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw06", workspace: work });
  const bad = await api("/sess-agw06/agent-window", "POST", { nope: 1 });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toContain("config");
});

test("exec keeps secrets out of every other call: env values ride only the command's own arguments", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw07", workspace: work });
  const res = await api("/sess-agw07/exec", "POST", { argv: ["echo", "hi"], env: { TOKEN: "s3cret-value" } });
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).toContain('"exit":0');
  // The value rides the exec call's own -e argument and appears in no other container call or record.
  expect(streamedArgs.some((a) => a.includes("TOKEN=s3cret-value"))).toBe(true);
  expect(JSON.stringify(calls.filter((c) => !JSON.stringify(c).includes("TOKEN=s3cret-value")))).not.toContain("s3cret-value");
  expect(JSON.stringify(await (await api("/sess-agw07", "GET")).json())).not.toContain("s3cret-value");
});

test("the shell wrapper still runs the command in its own group and the resize frame still reaches the runner", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-agw08", workspace: work });
  const { socket } = await open("sess-agw08");
  socket.send(JSON.stringify({ resize: { cols: 100, rows: 30 } }));
  await settle();
  expect(calls).toContainEqual(["exec", "--user", "agent", `${MACHINE_PREFIX}sess-agw08`, "tmux", "resize-window", "-t", "maipai-term", "-x", "100", "-y", "30"]);
  socket.close();
  await settle();
  expect(SANDBOX_EXEC_WRAPPER).toContain("setsid");
});
