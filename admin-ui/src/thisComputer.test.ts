import { describe, expect, test } from "bun:test";
import { gpuSummary, osWord } from "./ThisComputer";
import type { Hardware } from "./resourceData";

const base: Hardware = { platform: "linux", arch: "x64", totalRamGb: 31, cpuCount: 16, isAppleSilicon: false, unifiedMemoryGb: 0, cudaDevices: [], freeDiskBytes: null, totalDiskBytes: null, osVersion: "7.0.0" };

describe("what the Stack says it found", () => {
  test("two cards are counted, one is singular, none says the processor is used", () => {
    const card = { index: 0, name: "NVIDIA GeForce RTX 3070", vramBytes: 8 * 1024 ** 3 };
    expect(gpuSummary({ ...base, cudaDevices: [card, { ...card, index: 1 }] })).toBe("2 graphics cards found");
    expect(gpuSummary({ ...base, cudaDevices: [card] })).toBe("1 graphics card found");
    expect(gpuSummary(base)).toContain("No graphics card found");
  });
  test("Apple silicon names its shared memory, and the system reads in words", () => {
    expect(gpuSummary({ ...base, platform: "darwin", isAppleSilicon: true, unifiedMemoryGb: 128 })).toBe("Apple silicon, 128 GB of shared memory");
    expect(osWord(base)).toBe("Linux 7.0.0, x64");
    expect(osWord({ ...base, platform: "win32", osVersion: "11" })).toBe("Windows 11, x64");
  });
});

describe("the laptop-and-eGPU line", () => {
  test("the hottest temperature of each device is picked with its fan", async () => {
    const { keyReadings } = await import("./ThisComputer");
    const t = (id: string, device_id: string, value: number) => ({ id, device_id, kind: "temperature" as const, label: "Temperature", unit: "C", value, warn_at: null, critical_at: null });
    const care = {
      machine: { kind: "laptop" as const, name: "Laptop", egpu: true, summary: "Laptop with an eGPU" }, sampled_at: null, now: "", management: { allowed: false, setting: "x", lease_minutes: 15, helper_installed: false },
      devices: [{ id: "machine", kind: "computer" as const, name: "Laptop", detail: null, parent_id: null, external: false, provider: "machine" }, { id: "gpu1", kind: "gpu" as const, name: "NVIDIA GeForce RTX 3070", detail: null, parent_id: "machine", external: true, provider: "nvidia" }],
      sensors: [t("a", "gpu1", 25), t("b", "gpu1", 31), { id: "f", device_id: "gpu1", kind: "fan_speed" as const, label: "Fan", unit: "%", value: 35, warn_at: null, critical_at: null }], controls: [], alerts: [], unavailable: [],
    };
    const rows = keyReadings(care);
    expect(rows).toHaveLength(1);
    expect([rows[0]!.temp.value, rows[0]!.fan?.value]).toEqual([31, 35]);
  });
});
