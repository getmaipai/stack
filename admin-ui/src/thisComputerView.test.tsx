import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ThisComputerView } from "./ThisComputer";
import type { Hardware } from "./resourceData";

const G = 1024 ** 3;
const hw: Hardware = { platform: "linux", arch: "x64", totalRamGb: 31, cpuCount: 16, isAppleSilicon: false, unifiedMemoryGb: 0, freeDiskBytes: 400 * G, totalDiskBytes: 900 * G, osVersion: "Ubuntu 24.04", cudaDevices: [
  { index: 0, name: "NVIDIA GeForce RTX 2070 with Max-Q Design", vramBytes: 8 * G, usedVramBytes: 4 * G },
  { index: 1, name: "NVIDIA GeForce RTX 3070", vramBytes: 8 * G },
] };
const dev = (id: string, kind: "gpu" | "computer", name: string, external = false) => ({ id, kind, name, detail: null, parent_id: id === "machine" ? null : "machine", external, provider: "x" });
const care = {
  machine: { kind: "laptop" as const, name: "Laptop", egpu: true, summary: "Laptop with an eGPU" }, sampled_at: null, now: "", management: { allowed: false, setting: "x", lease_minutes: 15, helper_installed: false },
  devices: [dev("machine", "computer", "Laptop"), dev("g0", "gpu", "NVIDIA GeForce RTX 2070 with Max-Q Design"), dev("g1", "gpu", "NVIDIA GeForce RTX 3070", true)],
  sensors: [{ id: "t", device_id: "g1", kind: "temperature" as const, label: "T", unit: "C", value: 83, warn_at: 80, critical_at: null }, { id: "f", device_id: "g1", kind: "fan_speed" as const, label: "F", unit: "%", value: 71, warn_at: null, critical_at: null }],
  controls: [], alerts: [{ sensor_id: "t", device_id: "g1", level: "warning" as const, message: "The external graphics card is hot", value: 83, limit: 80 }], unavailable: [],
};

describe("This computer card", () => {
  test("laptop with an external card: each card is its own card, the external one is badged, temperature and fan show", () => {
    const html = renderToStaticMarkup(<ThisComputerView hw={hw} care={care} os={null} />);
    expect(html).toContain('data-testid="care-card"');
    expect(html).toContain("Laptop with an eGPU");
    expect(html).toContain("RTX 2070");
    expect(html).toContain("RTX 3070");
    expect(html.match(/External/g)).toHaveLength(1);
    expect(html).toContain("83°C");
    expect(html).toContain("71%");
    expect(html).toContain("1 alert");
    expect(html).not.toContain(">Disk<");
  });
  test("Apple silicon shows shared memory and no empty rows, no card, no external badge", () => {
    const mac = { ...hw, platform: "darwin", arch: "arm64", isAppleSilicon: true, unifiedMemoryGb: 128, cudaDevices: [] };
    const html = renderToStaticMarkup(<ThisComputerView hw={mac} care={null} os={null} />);
    expect(html).not.toContain("Shared memory");
    expect(html).toContain("Shares all 128 GB");
    expect(html).toContain("Apple silicon graphics");
    expect(html).not.toContain("External");
    expect(html).not.toContain("No graphics card");
  });
  test("a computer with no card says so, and the updates line carries the os-line testid", () => {
    const bare = { ...hw, cudaDevices: [] };
    const os = { supported: true, reason: null, provider: "apt", checked: true, checked_at: null, list_refreshed_at: null, pending: [], security_count: 0, reboot_required: false, reboot_reasons: [], can_apply: true, apply_blocked: null, apply_setting: "x", reboot_allowed: false, run: { state: "idle" as const, action: null, started_at: null, finished_at: null, message: null } };
    const html = renderToStaticMarkup(<ThisComputerView hw={bare} care={null} os={os} go={() => undefined} />);
    expect(html).toContain("No graphics card found");
    expect(html).toContain('data-testid="os-line"');
    expect(html).toContain("Up to date");
  });
  test("each graphics card is its own card, and the memory ring shows when usage is known", () => {
    const html = renderToStaticMarkup(<ThisComputerView hw={hw} care={care} os={null} memory={{ used: 12 * G, total: 31 * G }} />);
    expect(html.match(/aria-label="RTX (2070|3070)"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Memory in use"');
    expect(html).toContain("39%");
    expect(html).toContain("The external graphics card");
  });
  test("a computer with no readings and no updates draws no temperatures or updates card", () => {
    const html = renderToStaticMarkup(<ThisComputerView hw={hw} care={null} os={null} />);
    expect(html).not.toContain('aria-label="Temperatures and fans"');
    expect(html).not.toContain('aria-label="Updates"');
  });
});
