// W3-E (T1): the terminal websocket into a sandbox machine, driven through the real route with a fake spawner and runner (no real container).
// Rules under test: keystrokes reach the attach process and its output comes back as binary frames; a resize frame reaches the runner;
// a caller with no credential is refused; an unknown id is refused; closing the socket kills only the attach process, so tmux keeps the shell.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveOptions } from "@/daemon";
import { MACHINE_PREFIX, SandboxService, setSandboxServiceForTests, type ContainerRunner, type ExecChunk, type ProcessSpawner, type SandboxConfig, type SpawnedProcess } from "@/lib/sandbox";
import { homeViewToken } from "@/lib/adultView";

let slowAttach = false;
let root: string; let work: string; let calls: string[][]; let machines: Map<string, string>; let lockOk: boolean; let now: number; let networks: string[];

const fake: ContainerRunner = async (args) => {
  calls.push(args);
  if (slowAttach && args.includes("resize-window") && args.includes("80")) await Bun.sleep(60);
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
const make = () => new SandboxService(fake, config(), () => now, undefined, fakeSpawner);

const servers: Array<{ stop(force?: boolean): void }> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sbx-term-")); work = join(root, "person", "session", "work"); mkdirSync(work, { recursive: true });
  slowAttach = false; calls = []; machines = new Map(); lockOk = true; now = 1_000_000; networks = []; procs = []; spawnArgs = [];
});
afterEach(async () => { for (const s of servers.splice(0)) s.stop(true); setSandboxServiceForTests(undefined); rmSync(root, { recursive: true, force: true }); });

const settle = () => new Promise((resolve) => setTimeout(resolve, 120));
const bytesOf = async (data: unknown): Promise<Uint8Array> => {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(await (data as Blob).arrayBuffer());
};

async function open(id: string, token: string | null) {
  const stack = Bun.serve({ ...serveOptions(), port: 0 });
  servers.push(stack);
  const socket = new WebSocket(`ws://127.0.0.1:${stack.port}/stack/v1/sandboxes/${id}/terminal`, { headers: token === null ? {} : { "x-maipai-home-token": token } } as never);
  const frames: Array<{ binary: boolean; data: Uint8Array }> = [];
  socket.onmessage = (event) => { void bytesOf(event.data).then((data) => { frames.push({ binary: typeof event.data !== "string", data }); }); };
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("socket did not open")); });
  return { socket, frames };
}

test("keystrokes written over the socket come back as binary frames containing the shell's answer", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-term01", workspace: work });
  const { socket, frames } = await open("sess-term01", homeViewToken());
  socket.send(new TextEncoder().encode("echo hi\n"));
  await settle();
  expect(Buffer.concat(procs[0]!.written).toString()).toContain("echo hi\n");
  procs[0]!.push("hi\r\n");
  await settle();
  expect(frames.some((f) => f.binary && new TextDecoder().decode(f.data).includes("hi"))).toBe(true);
  // The attach runs tmux in the workspace as the unprivileged user, exactly as exec does.
  expect(spawnArgs[0]).toEqual(["exec", "--interactive", "--tty", "--user", "agent", "--workdir", "/workspace", `${MACHINE_PREFIX}sess-term01`, "tmux", "-u", "new-session", "-A", "-s", "maipai-term", ";", "set-option", "-g", "status", "off"]);
  socket.close();
});

test("a resize frame reaches the runner as a tmux resize-window call", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-term02", workspace: work });
  const { socket } = await open("sess-term02", homeViewToken());
  socket.send(JSON.stringify({ resize: { cols: 120, rows: 40 } }));
  await settle();
  expect(calls).toContainEqual(["exec", "--user", "agent", `${MACHINE_PREFIX}sess-term02`, "tmux", "resize-window", "-t", "maipai-term", "-x", "120", "-y", "40"]);
  socket.close();
});

test("a size and keys sent while the attach is still starting are applied, not dropped", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-term05", workspace: work });
  slowAttach = true;
  const { socket } = await open("sess-term05", homeViewToken());
  socket.send(JSON.stringify({ resize: { cols: 33, rows: 40 } }));
  socket.send(new TextEncoder().encode("ls\n"));
  await settle(); await settle();
  expect(calls).toContainEqual(["exec", "--user", "agent", `${MACHINE_PREFIX}sess-term05`, "tmux", "resize-window", "-t", "maipai-term", "-x", "33", "-y", "40"]);
  expect(Buffer.concat(procs[0]!.written).toString()).toContain("ls\n");
  socket.close();
});

test("a caller with no credential is refused before the upgrade", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-term03", workspace: work });
  const stack = Bun.serve({ ...serveOptions(), port: 0 }); servers.push(stack);
  const res = await fetch(`http://127.0.0.1:${stack.port}/stack/v1/sandboxes/sess-term03/terminal`, { headers: { host: `127.0.0.1:${stack.port}`, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": btoa("0123456789abcdef") } });
  expect(res.status).toBe(401);
  expect(((await res.json()) as { error: string }).error).toContain("token");
});

test("an unknown sandbox id is refused with 404", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-term04", workspace: work });
  const stack = Bun.serve({ ...serveOptions(), port: 0 }); servers.push(stack);
  const res = await fetch(`http://127.0.0.1:${stack.port}/stack/v1/sandboxes/sess-nope01/terminal`, { headers: { host: `127.0.0.1:${stack.port}`, "x-maipai-home-token": homeViewToken(), upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": btoa("0123456789abcdef") } });
  expect(res.status).toBe(404);
});

test("closing the socket kills only the attach process and leaves the sandbox running", async () => {
  const service = make(); setSandboxServiceForTests(service);
  await service.create({ id: "sess-term05", workspace: work });
  const { socket } = await open("sess-term05", homeViewToken());
  socket.close();
  await settle();
  expect(procs).toHaveLength(1);
  expect(procs[0]!.killed).toBe(true);
  expect(calls.some((c) => c[0] === "stop")).toBe(false);
  expect(service.get("sess-term05").state).toBe("running");
});
test("a --tty call gets a real pseudo-terminal: the command sees a terminal, hears keys and reports its exit", async () => {
  const { ptySpawner, usesPty } = await import("@/lib/sandbox");
  expect(usesPty(["exec", "--interactive", "--tty", "m"])).toBe(true);
  expect(usesPty(["exec", "m", "true"])).toBe(false);
  const proc = ptySpawner("/bin/sh", ["-c", "test -t 0 && echo is-a-terminal; read line; echo got:$line; exit 3"]);
  let out = "";
  const reading = (async () => { for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk); })();
  proc.stdin.write(new TextEncoder().encode("hello\n"));
  expect(await proc.exited).toBe(3);
  await reading;
  expect(out).toContain("is-a-terminal");
  expect(out).toContain("got:hello");
});
