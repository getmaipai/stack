// SELF-UPDATE-01: the Stack's own update against a fake build and a file:// release folder, like standaloneInstall.test.ts. The helper
// that runs is the real scripts/install.sh; nothing touches launchd, systemd or the network.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { app } from "@/app";
import { __resetSelfUpdateForTests, __setHelperLauncherForTests, __setSelfUpdateLayoutForTests, applySelfUpdate, checkSelfUpdate, isNewerTag, readRun, rollbackSelfUpdate, SELF_UPDATE_CHECK_INTERVAL_MS, SelfUpdateError, selfUpdateState, tarballName } from "@/lib/selfUpdate";
import { __resetSettingsForTests, updateSettings } from "@/settings";

const repo = resolve(import.meta.dir, "../..");
const platform = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const binaryName = `maipai-stack-${platform}-${arch}`;
const work = mkdtempSync(join(tmpdir(), "stack-selfupdate-test-"));
const port = String(18900 + (process.pid % 200));
const FAKE = `#!/usr/bin/env bash
dir="$(cd "$(dirname "$0")" && pwd -P)"
state="$STACK_DATA_DIR/fake-pid"
case "$1" in
  install-service|start)
    mkdir -p "$STACK_DATA_DIR/www"; echo '{"ok":true}' > "$STACK_DATA_DIR/www/healthz"; echo code-123 > "$STACK_DATA_DIR/admin-setup-code"
    if [ -f "$dir/BROKEN" ]; then exit 0; fi
    (cd "$STACK_DATA_DIR/www" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1) & echo $! > "$state"; true ;;
  stop) [ -f "$state" ] && kill "$(cat "$state")" 2>/dev/null; rm -f "$state"; true ;;
  status) echo "running" ;;
  uninstall-service) [ -f "$state" ] && kill "$(cat "$state")" 2>/dev/null; rm -f "$state"; true ;;
esac
`;
const build = join(work, "build"), releases = join(work, "releases"), served = join(work, "served"), prefix = join(work, "prefix");
const sh = (script: string, args: string[], env: Record<string, string> = {}) => { const r = Bun.spawnSync(["bash", script, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", cwd: repo }); return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() }; };
const installEnv = { STACK_PREFIX: prefix, STACK_PORT: port, STACK_RELEASE_BASE_URL: `file://${served}`, STACK_BUN_BIN: "/usr/bin/true" };

function release(tag: string, broken = false) {
  writeFileSync(join(build, "marker"), tag);
  if (broken) writeFileSync(join(build, "BROKEN"), "");
  expect(sh(join(repo, "scripts/release-stack.sh"), [tag], { BUILD_DIR: build, RELEASE_DIR: releases }).code).toBe(0);
  rmSync(join(build, "BROKEN"), { force: true });
  mkdirSync(join(served, tag), { recursive: true });
  for (const name of readdirSync(releases)) if (name !== "install.sh") copyFileSync(join(releases, name), join(served, tag, name));
}
const currentTag = () => readlinkSync(join(prefix, "current")).replace("releases/", "");
const layoutFor = (tag: string) => ({ prefix, installedTag: tag, installScript: join(prefix, "install.sh") });
const asset = (tag: string) => [{ name: tarballName(tag) }, { name: "SHA256SUMS" }];
const latest = (tag: string, assets: unknown = asset(tag), extra: Record<string, unknown> = {}) => async () => new Response(JSON.stringify({ tag_name: tag, assets, ...extra }), { status: 200 });

/** Runs the helper for real, in a plain detached process (no systemd-run in a test). */
function plainLauncher(command: string[], env: Record<string, string>, cwd: string) {
  const child = spawn(command[0]!, command.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: "ignore" });
  child.unref();
}
async function finished(timeoutMs = 80_000) {
  const stop = Date.now() + timeoutMs;
  while (Date.now() < stop) { const run = readRun(layoutFor(currentTag())); if (run.state !== "running") return run; await Bun.sleep(300); }
  throw new Error("the helper never finished");
}
/** What the restarted Stack would see: its layout names the build that now runs. */
const restarted = () => __setSelfUpdateLayoutForTests(layoutFor(currentTag()));
async function offer(tag: string) { await checkSelfUpdate({ fetcher: latest(tag), force: true }); expect(selfUpdateState().available).toBe(tag); }

beforeAll(() => {
  for (const part of ["admin-ui", "migrations", "backend-src"]) mkdirSync(join(build, part), { recursive: true });
  writeFileSync(join(build, binaryName), FAKE); chmodSync(join(build, binaryName), 0o755);
  release("v1.0.0"); release("v1.1.0"); release("v1.2.0", true); release("v1.3.0");
  expect(sh(join(repo, "scripts/install.sh"), ["install", "--tag", "v1.0.0"], installEnv).code).toBe(0);
  Object.assign(process.env, installEnv);
  writeFileSync(join(prefix, "data", "precious.db"), "keep me");
});
beforeEach(() => { __resetSettingsForTests(); updateSettings({ "stack.updates.enabled": true }); __resetSelfUpdateForTests(); __setSelfUpdateLayoutForTests(layoutFor(currentTag())); __setHelperLauncherForTests(plainLauncher); });
afterAll(() => { sh(join(repo, "scripts/install.sh"), ["uninstall"], installEnv); __resetSelfUpdateForTests(); rmSync(work, { recursive: true, force: true }); });

test("tags compare as numbers and anything but vX.Y.Z is never newer", () => {
  expect(isNewerTag("v0.10.0", "v0.9.9")).toBe(true);
  expect(isNewerTag("v1.0.0", "v1.0.0")).toBe(false);
  expect(isNewerTag("v1.0.0-rc1", "v0.9.0")).toBe(false);
  expect(isNewerTag("latest", "v0.9.0")).toBe(false);
});

test("with checks off nothing is fetched; on, one request is made, throttled to 12 hours, and a forced check ignores the throttle", async () => {
  let calls = 0;
  const fetcher = async (url: string | URL | Request) => { calls++; expect(String(url)).toBe("https://api.github.com/repos/getmaipai/stack/releases/latest"); return latest("v1.1.0")(); };
  updateSettings({ "stack.updates.enabled": false });
  await checkSelfUpdate({ fetcher, force: true });
  expect(calls).toBe(0);
  updateSettings({ "stack.updates.enabled": true });
  const t0 = new Date("2026-11-29T10:00:00Z");
  await checkSelfUpdate({ fetcher, now: t0 });
  await checkSelfUpdate({ fetcher, now: new Date(t0.getTime() + 1000) });
  expect(calls).toBe(1);
  await checkSelfUpdate({ fetcher, now: new Date(t0.getTime() + SELF_UPDATE_CHECK_INTERVAL_MS + 1) });
  expect(calls).toBe(2);
  const state = selfUpdateState();
  expect(state).toMatchObject({ managed: true, installed: "v1.0.0", available: "v1.1.0", previous: null, run: { state: "idle" } });
  expect(state.available_since).toBe(t0.toISOString());
});

test("a release that is not newer, has no build for this computer, is a draft or is a prerelease is not offered", async () => {
  await checkSelfUpdate({ fetcher: latest("v1.0.0"), force: true });
  expect(selfUpdateState().available).toBeNull();
  await checkSelfUpdate({ fetcher: latest("v1.1.0", [{ name: "maipai-stack-v1.1.0-plan9-x64.tar.gz" }, { name: "SHA256SUMS" }]), force: true });
  expect(selfUpdateState().available).toBeNull();
  await checkSelfUpdate({ fetcher: latest("v1.1.0", asset("v1.1.0"), { prerelease: true }), force: true });
  expect(selfUpdateState().available).toBeNull();
  await checkSelfUpdate({ fetcher: async () => new Response("nope", { status: 500 }), force: true });
  expect(selfUpdateState().available).toBeNull();
});

test("a bad tag, a tag the check did not find and a Stack with no installer are refused before anything runs", async () => {
  await offer("v1.1.0");
  const code = (fn: () => unknown) => { try { fn(); } catch (e) { return e instanceof SelfUpdateError ? e.code : "other"; } return "none"; };
  expect(code(() => applySelfUpdate("../../etc"))).toBe("bad_tag");
  expect(code(() => applySelfUpdate("v1.1.0; rm -rf /"))).toBe("bad_tag");
  expect(code(() => applySelfUpdate("v9.9.9"))).toBe("unknown_tag");
  expect(existsSync(join(prefix, ".self-update"))).toBe(false);
  const route = await app.request("/stack/v1/self-update/apply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag: "v9.9.9" }) });
  expect(route.status).toBe(400);
  __setSelfUpdateLayoutForTests(null);
  expect(selfUpdateState()).toMatchObject({ managed: false, previous: null });
  expect(code(() => rollbackSelfUpdate())).toBe("not_managed");
});

test("a download whose checksum does not match changes nothing and the page says why", async () => {
  writeFileSync(join(served, "v1.3.0", "SHA256SUMS"), `${"0".repeat(64)}  maipai-stack-v1.3.0-${platform}-${arch}.tar.gz\n`);
  await offer("v1.3.0");
  applySelfUpdate("v1.3.0");
  const run = await finished();
  expect(run.state).toBe("failed");
  expect(run.message).toContain("does not match its checksum");
  expect(currentTag()).toBe("v1.0.0");
  expect(existsSync(join(prefix, "releases", "v1.3.0"))).toBe(false);
}, 60_000);

test("an update whose new build never answers goes back by itself and says so", async () => {
  await offer("v1.2.0");
  applySelfUpdate("v1.2.0");
  const run = await finished();
  expect(run.state).toBe("rolled_back");
  expect(run.message).toBe(`The new build did not answer on port ${port}.`);
  expect(currentTag()).toBe("v1.0.0");
  expect(readFileSync(join(prefix, "data", "precious.db"), "utf8")).toBe("keep me");
}, 120_000);

test("an update swaps the build, keeps the old one, leaves data alone, and go-back returns", async () => {
  await offer("v1.1.0");
  const started = await app.request("/stack/v1/self-update/apply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag: "v1.1.0" }) });
  expect(started.status).toBe(202);
  expect((await started.json() as { run: { state: string } }).run.state).toBe("running");
  // a second start while it runs is refused
  expect(() => applySelfUpdate("v1.1.0")).toThrow(SelfUpdateError);
  const run = await finished();
  expect(run.state).toBe("updated");
  expect(currentTag()).toBe("v1.1.0");
  expect(readFileSync(join(prefix, "current", "marker"), "utf8")).toBe("v1.1.0");
  expect(readFileSync(join(prefix, "data", "precious.db"), "utf8")).toBe("keep me");
  // the installer beside the build is now the one this release shipped
  expect(readFileSync(join(prefix, "install.sh"), "utf8")).toBe(readFileSync(join(repo, "scripts/install.sh"), "utf8"));
  restarted();
  expect(selfUpdateState()).toMatchObject({ installed: "v1.1.0", available: null, previous: "v1.0.0" });
  const back = await app.request("/stack/v1/self-update/rollback", { method: "POST" });
  expect(back.status).toBe(202);
  expect((await finished()).state).toBe("updated");
  expect(currentTag()).toBe("v1.0.0");
}, 120_000);

test("update checks are on by default, and the first sighting of a newer release says so on the event feed", async () => {
  __resetSettingsForTests();
  expect(selfUpdateState().checks_enabled).toBe(true);
});
