import type { CareEnv, Provider, Snapshot } from "../types";
import { device } from "../types";

const LAPTOP = new Set([8, 9, 10, 14, 30, 31, 32]);
const DESKTOP = new Set([3, 4, 5, 6, 7, 13, 15, 16, 35, 36]);
const SERVER = new Set([17, 23, 24, 25, 28]);

/** Which pictures cards sit behind a Thunderbolt or other external port (the kernel marks them "removable"). */
export function externalCards(env: CareEnv): string[] {
  const out: string[] = [];
  for (const entry of env.list("/sys/bus/pci/devices")) {
    if (!(env.readText(`/sys/bus/pci/devices/${entry}/class`) ?? "").startsWith("0x03")) continue;
    if ((env.readText(`/sys/bus/pci/devices/${entry}/removable`) ?? "").trim() === "removable") out.push(entry);
  }
  return out;
}

export const machineProvider: Provider = {
  id: "machine",
  why: () => "The kind of computer is read from the system.",
  async read(env): Promise<Snapshot> {
    let kind: "laptop" | "desktop" | "server" | "mac" | "unknown" = "unknown";
    let name = "This computer";
    let detail: string | null = null;
    if (env.platform === "darwin") {
      kind = "mac";
      const model = (await env.run("sysctl", ["-n", "hw.model"])).out.trim();
      name = model || "Mac";
    } else if (env.platform === "linux") {
      const chassis = Number.parseInt((env.readText("/sys/class/dmi/id/chassis_type") ?? "").trim(), 10);
      kind = LAPTOP.has(chassis) ? "laptop" : DESKTOP.has(chassis) ? "desktop" : SERVER.has(chassis) ? "server" : "unknown";
      const product = (env.readText("/sys/class/dmi/id/product_name") ?? "").trim();
      const vendor = (env.readText("/sys/class/dmi/id/sys_vendor") ?? "").trim();
      name = [vendor, product].filter(Boolean).join(" ") || name;
      detail = kind === "unknown" ? null : kind;
    }
    return { devices: [device("machine", "computer", name, "machine", { detail })], sensors: [], controls: [] };
  },
  async apply() { return "The machine provider has no controls."; },
};
