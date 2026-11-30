// OS-UPDATES-01: the apt and macOS providers against fake package-manager output, the route rules, and the "never without the setting" guard.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "@/app";
import { __setCareEnvForTests, realEnv } from "@/care/env";
import type { CareEnv } from "@/care/types";
import { __osRunDone, __resetOsUpdatesForTests, applyOsUpdates, checkOsUpdates, history, osUpdatesState, parseAptSimulation, parseSoftwareUpdate } from "@/osupdates/service";
import { __resetSettingsForTests, updateSettings } from "@/settings";

const APT = `NOTE: This is only a simulation!
Inst libnss-systemd [255.4-1ubuntu8.18] (255.4-1ubuntu8.19 Ubuntu:24.04/noble-updates [amd64])
Inst openssl [3.0.13-0ubuntu3.4] (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-security [amd64])
Conf openssl (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-security [amd64])
`;
const MAC = `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: Command Line Tools for Xcode 27.2-27.2
	Title: Command Line Tools for Xcode 27.2, Version: 27.2, Size: 521120KiB, Recommended: YES, 
* Label: macOS 27.2.1-26B131
	Title: macOS 27.2.1, Version: 27.2.1, Size: 6065189KiB, Recommended: YES, Action: restart,
`;

let root = ""; let calls: string[] = []; let platform: NodeJS.Platform = "linux"; let exit = 0; let simulation = APT;
const put = (path: string, text = "") => { const f = join(root, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
function fakeEnv(): CareEnv {
  return {
    ...realEnv(root), platform,
    run: async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "apt-get") return { code: 0, out: simulation };
      if (cmd === "softwareupdate") return { code: 0, out: MAC };
      if (cmd === "sudo") return { code: exit, out: exit ? "boom" : "done" };
      return { code: 127, out: "" };
    },
  };
}
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "os-test-")); calls = []; platform = "linux"; exit = 0; simulation = APT; put("usr/bin/apt-get"); put("usr/local/sbin/maipai-osctl"); put("var/lib/apt/periodic/update-success-stamp"); __resetSettingsForTests(); __resetOsUpdatesForTests(); __setCareEnvForTests(fakeEnv()); });
afterEach(() => { __setCareEnvForTests(null); rmSync(root, { recursive: true, force: true }); });

test("parsers: apt simulation lines and macOS listing", () => {
  expect(parseAptSimulation(APT).map((i) => [i.name, i.to, i.security])).toEqual([["libnss-systemd", "255.4-1ubuntu8.19", false], ["openssl", "3.0.13-0ubuntu3.5", true]]);
  expect(parseSoftwareUpdate(MAC).map((i) => [i.name, i.to])).toEqual([["Command Line Tools for Xcode 27.2", "27.2"], ["macOS 27.2.1", "27.2.1"]]);
});

test("Linux: pending count, security count, restart needed with its reason", async () => {
  put("var/run/reboot-required"); put("var/run/reboot-required.pkgs", "linux-image-7.0.0\n");
  const s = await osUpdatesState();
  expect([s.supported, s.pending.length, s.security_count, s.reboot_required, s.reboot_reasons]).toEqual([true, 2, 1, true, ["linux-image-7.0.0"]]);
  expect(s.list_refreshed_at).not.toBeNull();
});

test("applying is refused until the setting is on, and then runs the helper's upgrade verb only, never a restart", async () => {
  await expect(applyOsUpdates()).rejects.toMatchObject({ code: "not_allowed" });
  expect(calls.some((c) => c.includes("upgrade") && c.startsWith("sudo"))).toBe(false);
  updateSettings({ "stack.osupdates.apply": true });
  await applyOsUpdates(); await __osRunDone();
  expect(calls.filter((c) => c.startsWith("sudo"))).toEqual(["sudo -n /usr/local/sbin/maipai-osctl upgrade"]);
  expect(calls.join("\n")).not.toMatch(/reboot|shutdown/);
  expect(history()[0]).toMatchObject({ action: "apply", ok: true, pending_before: 2 });
});

test("without the helper the state says why and apply is blocked", async () => {
  rmSync(join(root, "usr/local/sbin/maipai-osctl"));
  updateSettings({ "stack.osupdates.apply": true });
  const s = await osUpdatesState();
  expect(s.can_apply).toBe(false); expect(s.apply_blocked).toContain("helper");
  await expect(applyOsUpdates()).rejects.toMatchObject({ code: "blocked" });
});

test("a failed run is recorded as failed with the helper's words", async () => {
  updateSettings({ "stack.osupdates.apply": true }); exit = 1;
  await applyOsUpdates(); await __osRunDone();
  const s = await osUpdatesState();
  expect(s.run).toMatchObject({ state: "failed", message: "boom" });
});

test("Check now refreshes through the helper's refresh verb", async () => {
  const s = await checkOsUpdates();
  expect(calls).toContain("sudo -n /usr/local/sbin/maipai-osctl refresh");
  expect(s.run.state).toBe("done");
});

test("macOS: nothing until Check now, then the list; apply is not offered and says to use System Settings", async () => {
  platform = "darwin"; __setCareEnvForTests(fakeEnv());
  expect((await osUpdatesState()).checked).toBe(false);
  const s = await checkOsUpdates();
  expect([s.checked, s.pending.length, s.reboot_required, s.can_apply]).toEqual([true, 2, true, false]);
  expect(s.apply_blocked).toContain("System Settings");
  updateSettings({ "stack.osupdates.apply": true });
  await expect(applyOsUpdates()).rejects.toMatchObject({ code: "blocked" });
});

test("a computer with no package manager says not available and why", async () => {
  rmSync(join(root, "usr/bin/apt-get"));
  const s = await osUpdatesState();
  expect(s.supported).toBe(false); expect(s.reason).toContain("not available on this computer");
  await expect(checkOsUpdates()).rejects.toMatchObject({ code: "not_supported" });
});

test("routes: state, 403 without the setting, history", async () => {
  expect((await app.request("/stack/v1/os-updates")).status).toBe(200);
  const apply = await app.request("/stack/v1/os-updates/apply", { method: "POST" });
  expect(apply.status).toBe(403);
  expect((await app.request("/stack/v1/os-updates/history")).status).toBe(200);
});
