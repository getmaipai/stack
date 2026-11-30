import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { __resetHealthForTests, attentionCounts, list as listHealth } from "@/lib/health";
import { __resetAttentionForTests, __setAttentionProvidersForTests, SNOOZE_MS, snoozeAttention, sweepAttention, withSnooze, type AttentionProvider } from "@/lib/attention";
import {
  careProvider, diskProvider, downloadsProvider, egressProvider, osUpdatesProvider, partsUpdatesProvider, settingsProvider, stackReleaseProvider,
  type CareView, type OsView, type SeenStore,
} from "@/lib/attentionProviders";
import { __resetEventsForTests, eventsAfter } from "@/lib/events";
import { __resetStackStatusForTests, __setStatusHardwareForTests, stackStatus } from "@/lib/stackStatus";
import type { HardwareInfo } from "@/lib/hardware";

const GB = 1_000_000_000;
const hw = (freeDiskBytes = 500 * GB) => ({ platform: "linux", arch: "x64", totalRamGb: 32, cpuCount: 8, isAppleSilicon: false, unifiedMemoryGb: null, cudaDevices: [], freeDiskBytes } as unknown as HardwareInfo);
const T0 = new Date("2026-11-30T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const codes = () => listHealth().map((i) => i.code).sort();
const sweep = (p: AttentionProvider[], now = T0, freeDisk = 500 * GB) => { __setAttentionProvidersForTests(p); return sweepAttention({ now, force: true, hardware: async () => hw(freeDisk) }); };

beforeEach(() => { __setAttentionProvidersForTests(null); __resetAttentionForTests(); __resetHealthForTests(); __resetEventsForTests(); __resetStackStatusForTests(); __setStatusHardwareForTests(null); });

describe("registry", () => {
  test("a source's problem appears, shows its fix, and clears when the source stops reporting it", async () => {
    let free = 1 * GB;
    const p = diskProvider();
    await sweep([p], T0, free);
    expect(codes()).toEqual(["disk-full"]);
    expect(listHealth()[0]!.fix).toEqual({ label: "Free space", action: "open_screen", screen: "models" });
    free = 500 * GB;
    await sweep([p], at(1000), free);
    expect(codes()).toEqual([]);
  });

  test("info is never counted as needing attention, in the status headline or the problems list", async () => {
    let os: OsView = { supported: true, pending: 3, security: 0, reboot_required: false, apply_wanted: false, helper_problem: null };
    await sweep([osUpdatesProvider(async () => os)]);
    expect(listHealth()[0]).toMatchObject({ code: "os-updates.available", severity: "info" });
    expect(attentionCounts()).toEqual({ needs: 0, info: 1 });
    const status = await stackStatus(hw());
    expect(status.health).toBe("ok"); expect(status.problems).toEqual([]);
    os = { ...os, reboot_required: true };
    await sweep([osUpdatesProvider(async () => os)], at(1000));
    expect(attentionCounts()).toEqual({ needs: 1, info: 1 });
    expect((await stackStatus(hw())).health).toBe("degraded");
  });

  test("the event carries the counts so Home can raise one notice", async () => {
    await sweep([diskProvider()], T0, 1 * GB);
    const event = eventsAfter(0).find((e) => e.id === "health.changed" && e.data.code === "disk-full")!;
    expect(event.data).toMatchObject({ open: true, severity: "warning", needs: 1, info: 0 });
    await sweep([diskProvider()], at(1000));
    expect(eventsAfter(0).filter((e) => e.id === "health.changed").at(-1)!.data).toMatchObject({ open: false, needs: 0 });
  });

  test("snooze hides a snoozable item for a day, then it returns while the condition lasts", async () => {
    const os: OsView = { supported: true, pending: 2, security: 0, reboot_required: false, apply_wanted: false, helper_problem: null };
    const p = osUpdatesProvider(async () => os);
    await sweep([p]);
    expect(withSnooze(listHealth())[0]).toMatchObject({ snoozable: true });
    expect(snoozeAttention("os-updates.available", T0)).toBe(true);
    expect(codes()).toEqual([]);
    await sweep([p], at(60_000));
    expect(codes()).toEqual([]);
    await sweep([p], at(SNOOZE_MS + 60_000));
    expect(codes()).toEqual(["os-updates.available"]);
  });

  test("a non-snoozable or unknown item cannot be snoozed, and the route says so", async () => {
    await sweep([diskProvider()], T0, 1 * GB);
    expect(snoozeAttention("disk-full", T0)).toBe(false);
    expect(snoozeAttention("nope", T0)).toBe(false);
    expect((await app.request("/stack/v1/health/disk-full/snooze", { method: "POST" })).status).toBe(404);
  });

  test("a source that throws keeps what it last said", async () => {
    let boom = false;
    const flaky: AttentionProvider = { id: "flaky", prefix: "flaky.", collect: () => { if (boom) throw new Error("x"); return [{ code: "flaky.one", severity: "warning", title: "t", text: "t", cause: "c" }]; } };
    await sweep([flaky]);
    boom = true;
    await sweep([flaky], at(1000));
    expect(codes()).toEqual(["flaky.one"]);
  });

  test("the health route sweeps, and the snooze route hides the item", async () => {
    __setAttentionProvidersForTests([osUpdatesProvider(async () => ({ supported: true, pending: 1, security: 0, reboot_required: false, apply_wanted: false, helper_problem: null }))]);
    const body = await (await app.request("/stack/v1/health")).json() as { health: Array<{ code: string; snoozable?: boolean }> };
    expect(body.health).toMatchObject([{ code: "os-updates.available", snoozable: true }]);
    expect((await app.request("/stack/v1/health/os-updates.available/snooze", { method: "POST" })).status).toBe(200);
    expect(((await (await app.request("/stack/v1/health")).json()) as { health: unknown[] }).health).toEqual([]);
  });
});

describe("sources", () => {
  const os = (over: Partial<OsView> = {}): OsView => ({ supported: true, pending: 0, security: 0, reboot_required: false, apply_wanted: false, helper_problem: null, ...over });
  test("operating system updates: restart, security, routine, helper, unsupported", async () => {
    await sweep([osUpdatesProvider(async () => os({ pending: 4, security: 1, reboot_required: true, apply_wanted: true, helper_problem: "Install the helper." }))]);
    expect(listHealth().map((i) => [i.code, i.severity]).sort()).toEqual([["os-updates.helper-missing", "warning"], ["os-updates.restart-needed", "warning"], ["os-updates.security", "warning"]]);
    await sweep([osUpdatesProvider(async () => os({ supported: false, pending: 9 }))], at(1000));
    expect(codes()).toEqual([]);
  });

  test("Stack release: newer is info, a failed update is a warning, checks off hides it", async () => {
    const base = { checks_enabled: true, installed: "v0.2.7", available: "v0.2.8", run_state: "idle", run_message: null };
    await sweep([stackReleaseProvider(() => base)]);
    expect(listHealth()[0]).toMatchObject({ code: "stack-release.available", severity: "info", fix: { screen: "stack-version" } });
    await sweep([stackReleaseProvider(() => ({ ...base, available: "v0.2.7", run_state: "failed", run_message: "Disk full." }))], at(1000));
    expect(listHealth().map((i) => i.code)).toEqual(["stack-release.update-failed"]);
    await sweep([stackReleaseProvider(() => ({ ...base, checks_enabled: false }))], at(2000));
    expect(codes()).toEqual([]);
  });

  test("engines and models with newer builds are info", async () => {
    await sweep([partsUpdatesProvider(() => ({ engines: [{ name: "llama-server", installed: "b1", available: "b2" }], models: [{ id: "m", available: "r2" }, { id: "n", available: null }] }))]);
    expect(listHealth().map((i) => [i.code, i.severity]).sort()).toEqual([["updates-available.engines", "info"], ["updates-available.models", "info"]]);
    await sweep([partsUpdatesProvider(() => ({ engines: [{ name: "llama-server", installed: "b2", available: null }], models: [] }))], at(1000));
    expect(codes()).toEqual([]);
  });

  test("downloads: a token wait and a stall each raise, and clear", async () => {
    let jobs = [{ id: "a", kind: "model.install", state: "waiting_for_you", status: "needs_token", reason: null }, { id: "b", kind: "model.install", state: "stalled", status: null, reason: "No bytes for 5 minutes." }];
    await sweep([downloadsProvider(() => jobs)]);
    expect(codes()).toEqual(["downloads.needs-token", "downloads.stalled"]);
    jobs = [];
    await sweep([downloadsProvider(() => jobs)], at(1000));
    expect(codes()).toEqual([]);
  });

  test("settings: a restart waiting and Tailscale with no address", async () => {
    await sweep([settingsProvider(() => ({ pending: [{ key: "k", label: "Server URL" }], tailscale: "no_address" }))]);
    expect(codes()).toEqual(["settings-admin.tailscale-no-address", "settings-restart.needed"]);
    await sweep([settingsProvider(() => ({ pending: [], tailscale: "listening" }))], at(1000));
    expect(codes()).toEqual([]);
  });

  test("routes: down is an error, needs-login a warning, paused is ignored", async () => {
    await sweep([egressProvider(() => [{ name: "Home VPN", state: "down", paused: false }, { name: "Work", state: "needs_login", paused: false }, { name: "Off", state: "down", paused: true }, { name: "Fine", state: "up", paused: false }])]);
    expect(listHealth().map((i) => [i.code, i.severity]).sort()).toEqual([["egress-route.down.home-vpn", "error"], ["egress-route.login.work", "warning"]]);
  });

  const care = (over: Partial<CareView> = {}): CareView => ({ sampled: true, alerts: [], sensors: [], devices: [], controls: [], management: { allowed: false, helper_installed: true }, platform: "linux", ...over });
  const seenStore = (): SeenStore => { let v: Record<string, string> = {}; return { load: () => v, save: (n) => { v = n; } }; };
  test("hardware care: alerts, a stopped fan, a vanished eGPU, a changed control, a missing helper", async () => {
    const seen = seenStore();
    const gpu = { id: "gpu1", name: "External graphics card", external: true };
    const hot = { id: "t1", label: "CPU temperature", kind: "temperature", value: 82 };
    const view = care({ alerts: [{ sensor_id: "t1", level: "critical", message: "CPU temperature is 82 C." }], sensors: [hot, { id: "f1", label: "Fan 1", kind: "fan_speed", value: 0 }], devices: [gpu], controls: [{ id: "pl", label: "Power limit", value: 60, automatic: 100, held: false }], management: { allowed: true, helper_installed: false } });
    await sweep([careProvider(() => view, seen)]);
    expect(listHealth().map((i) => [i.code, i.severity]).sort()).toEqual([["care.alert.t1", "critical"], ["care.control-changed.pl", "info"], ["care.fan-stopped.f1", "error"], ["care.helper-missing", "warning"]]);
    expect(withSnooze(listHealth()).find((i) => i.code === "care.alert.t1")!.snoozable).toBeUndefined();
    await sweep([careProvider(() => care({ devices: [] }), seen)], at(1000));
    expect(codes()).toEqual(["care.device-missing.gpu1"]);
    expect(listHealth()[0]!.severity).toBe("error");
    await sweep([careProvider(() => care({ devices: [gpu] }), seen)], at(2000));
    expect(codes()).toEqual([]);
  });

  test("hardware care says nothing before the first reading", async () => {
    await sweep([careProvider(() => care({ sampled: false, alerts: [{ sensor_id: "t", level: "critical", message: "x" }] }), seenStore())]);
    expect(codes()).toEqual([]);
  });

  test("an idle fan on a cool machine is fine", async () => {
    await sweep([careProvider(() => care({ sensors: [{ id: "t1", label: "CPU", kind: "temperature", value: 40 }, { id: "f1", label: "Fan", kind: "fan_speed", value: 0 }] }), seenStore())]);
    expect(codes()).toEqual([]);
  });
});
