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
