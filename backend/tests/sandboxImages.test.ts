// The Stack builds its own sandbox and browser images when their files change. Fake runner only: nothing here touches a real image or machine.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_LABEL, SandboxImage, imageNote, browserImageSources, sandboxImageSources } from "@/lib/sandboxImages";
import { SandboxService, type ContainerRunner, type SandboxConfig } from "@/lib/sandbox";
import { BrowserService } from "@/lib/browserService";

let root: string; let work: string; let calls: string[][]; let images: Map<string, string | undefined>; let hasTmux: boolean; let buildOk: boolean; let gate: Promise<void>; let open: () => void; let running: number; let peak: number; let now: number; let machines: Map<string, string>;
const hold = () => { gate = new Promise((resolve) => { open = resolve; }); };

const fake: ContainerRunner = async (args) => {
  calls.push(args);
  const [a, b] = args;
  if (a === "image" && b === "list") return { code: 0, stderr: "", stdout: JSON.stringify([...images].map(([name, hash]) => ({ configuration: { name: `docker.io/library/${name}` }, variants: [{ config: { config: hash ? { Labels: { [IMAGE_LABEL]: hash } } : {} } }] }))) };
  if (a === "build") {
    running++; peak = Math.max(peak, running); await gate; running--;
    if (!buildOk) return { code: 1, stdout: "", stderr: "apk: network unreachable" };
    images.set(args[args.indexOf("-t") + 1]!, args[args.indexOf("-l") + 1]!.split("=")[1]);
    return { code: 0, stdout: "", stderr: "" };
  }
  if (a === "network" && b === "list") return { code: 0, stdout: JSON.stringify([{ id: "maipai-sandbox-net" }]), stderr: "" };
  if (a === "run") { machines.set(args[args.indexOf("--name") + 1]!, "running"); return { code: 0, stdout: "id", stderr: "" }; }
  if (a === "list") return { code: 0, stdout: JSON.stringify([...machines].map(([id, status]) => ({ status, configuration: { id } }))), stderr: "" };
  if (a === "exec" && args.join(" ").includes("command -v tmux")) return { code: hasTmux ? 0 : 127, stdout: "", stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};
const image = (name = "maipai-sandbox:test", sources = sandboxImageSources()) => new SandboxImage(fake, { name, ...sources, contextDir: join(root, "ctx", name.replace(":", "-")), now: () => now });
const config = (): SandboxConfig => ({ codingRoot: root, image: "maipai-sandbox:test", allowedPorts: [], gatewayAddress: "192.0.2.1", idleMs: 60_000, startTimeoutMs: 200, pollMs: 1 });
const service = (img: SandboxImage) => new SandboxService(fake, config(), () => now, undefined, () => { throw new Error("no terminal process in this test"); }, img);
const builds = () => calls.filter((c) => c[0] === "build");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "img-")); work = join(root, "p", "work"); mkdirSync(work, { recursive: true });
  calls = []; images = new Map(); hasTmux = true; buildOk = true; gate = Promise.resolve(); running = 0; peak = 0; now = 1_000_000; machines = new Map();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the sources carry every file each Containerfile copies", () => {
  for (const sources of [sandboxImageSources(), browserImageSources()]) {
    const text = sources.files[sources.dockerfile]!;
    const copied = [...text.matchAll(/^COPY\s+(\S+)\s/gm)].map((m) => m[1]!);
    expect(copied.length).toBeGreaterThan(0);
    for (const name of copied) expect(sources.files[name]).toBe(readFileSync(join(import.meta.dir, "..", "sandbox", name), "utf8"));
    expect(text).toBe(readFileSync(join(import.meta.dir, "..", "sandbox", sources.dockerfile), "utf8"));
  }
});

test("a missing image is built from a written-out context, labelled with the hash of its files", async () => {
  const img = image();
  expect(await img.ensure()).toBe("missing");
  await img.settled();
  const [build] = builds();
  expect(build).toContain(`${IMAGE_LABEL}=${img.hash}`);
  expect(existsSync(join(build!.at(-1)!, "gate-probe.sh"))).toBe(true);
  expect(await img.ensure()).toBe("current");
  expect(builds()).toHaveLength(1);
});

test("an image with no label or another hash is stale and rebuilt; a changed file changes the hash", async () => {
  images.set("maipai-sandbox:test", undefined);
  const img = image();
  expect(await img.ensure()).toBe("stale");
  await img.settled();
  expect(builds()).toHaveLength(1);
  const sources = sandboxImageSources();
  const changed = image("maipai-sandbox:test", { ...sources, files: { ...sources.files, "gate-probe.sh": "new" } });
  expect(changed.hash).not.toBe(img.hash);
  expect(await changed.inspect()).toBe("stale");
});

test("one build at a time, also across images, and never two of the same", async () => {
  hold();
  const a = image(); const b = image("maipai-browser:test", browserImageSources());
  await a.ensure(); await a.ensure(); await b.ensure();
  await Bun.sleep(5);
  expect(builds()).toHaveLength(1);
  open();
  await a.settled(); await b.settled();
  expect(builds()).toHaveLength(2);
  expect(peak).toBe(1);
});

test("a failed build is kept as a message and not retried until the wait is over", async () => {
  buildOk = false;
  const img = image();
  await img.ensure(); await img.settled();
  expect(img.error).toContain("network unreachable");
  await img.ensure(); await img.settled();
  expect(builds()).toHaveLength(1);
  now += 11 * 60_000;
  await img.ensure(); await img.settled();
  expect(builds()).toHaveLength(2);
});

test("the runtime route's facts show a build without waiting for it", async () => {
  hold();
  const img = image();
  const s = service(img);
  expect(await s.runtimeStatus()).toMatchObject({ image_built: false, detail: expect.stringContaining("being built") });
  open(); await img.settled();
  expect(await s.runtimeStatus()).toMatchObject({ image_built: true, detail: "" });
  images.set("maipai-sandbox:test", "old"); hold();
  expect(await s.runtimeStatus()).toMatchObject({ image_built: true, detail: expect.stringContaining("out of date") });
  open(); await img.settled();
});

test("a session asked for while there is no image yet is told to wait, and no machine is started", async () => {
  hold();
  const img = image();
  await expect(service(img).create({ id: "sess-new001", workspace: work })).rejects.toMatchObject({ code: "image_building", status: 503, message: expect.stringContaining("try again") });
  expect(calls.some((c) => c[0] === "run")).toBe(false);
  open(); await img.settled();
});

test("a terminal on a machine from an old image says what happened and what to do", async () => {
  images.set("maipai-sandbox:test", "old"); hold();
  const img = image();
  const s = service(img);
  await s.create({ id: "sess-old001", workspace: work });
  hasTmux = false;
  const failure = await s.terminal("sess-old001", { cols: 80, rows: 24 }).catch((e: Error) => e);
  expect(failure).toMatchObject({ code: "old_image", status: 409 });
  expect((failure as Error).message).toContain("older sandbox image");
  expect((failure as Error).message).toContain("being rebuilt");
  expect((failure as Error).message).toContain("Stop this session and open a new one");
  open(); await img.settled();
});

test("a browser session with no image yet is told to wait", async () => {
  hold();
  const img = image("maipai-browser:test", browserImageSources());
  const browser = new BrowserService(service(image()), fake, { image: "maipai-browser:test", idleMs: 1000, images: img });
  await expect(browser.start({ id: "web-000001" })).rejects.toMatchObject({ code: "image_building" });
  expect(calls.some((c) => c[0] === "run")).toBe(false);
  open(); await img.settled();
});

test("the built binary's backend-src carries the sandbox files the source imports", () => {
  expect(readFileSync(join(import.meta.dir, "..", "..", "scripts", "build-binary.sh"), "utf8")).toMatch(/for entry in [^;]*\bsandbox\b/);
});

test("image failure text tells the person when to try again", async () => {
  buildOk = false;
  const img = image();
  await img.ensure(); await img.settled();
  const text = imageNote(img, "missing");
  expect(text).toContain("Try again in 10 minutes.");
  expect(text).not.toContain("the Stack tries again");
});
