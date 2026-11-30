// The Razer laptop cooling pad (USB 1532:0f43). Its fan is driven by a root service running a temperature curve; a fixed speed
// stops that service for the length of the hold and "automatic" starts it again. The pad reports no readings without root.
import type { CareEnv, Provider, Snapshot } from "../types";
import { device } from "../types";

const VENDOR = "1532", PRODUCT = "0f43";
export const PAD_SPEEDS = ["30", "50", "70", "100"];
let lastSet: string = "auto";

function padPresent(env: CareEnv): boolean {
  for (const entry of env.list("/sys/bus/usb/devices")) {
    if ((env.readText(`/sys/bus/usb/devices/${entry}/idVendor`) ?? "").trim() === VENDOR && (env.readText(`/sys/bus/usb/devices/${entry}/idProduct`) ?? "").trim() === PRODUCT) return true;
  }
  return false;
}

export const razerPadProvider: Provider = {
  id: "razer-pad",
  why: () => "No Razer cooling pad is plugged in over USB.",
  async read(env: CareEnv): Promise<Snapshot> {
    const out: Snapshot = { devices: [], sensors: [], controls: [] };
    if (!padPresent(env)) return out;
    const helperOk = env.helperInstalled();
    out.devices.push(device("razer-pad", "fan", "Razer cooling pad", "razer-pad", { parent_id: "machine", external: true, detail: "USB fan under the laptop" }));
    out.controls.push({
      id: "razer-pad.fan", device_id: "razer-pad", label: "Pad fan", kind: "choice",
      help: "Automatic follows the pad's temperature curve (full speed above 75 C). A fixed speed holds until you give control back, the hold ends, or the computer gets too hot.",
      options: [{ value: "auto", label: "Automatic curve" }, ...PAD_SPEEDS.map((p) => ({ value: p, label: `${p}%` }))], min: null, max: null, step: null, unit: null,
      value: lastSet, automatic: "auto", writable: helperOk, reason: helperOk ? null : "The root helper is not installed on this computer.", held: null,
    });
    return out;
  },
  async apply(env, controlId, value) {
    if (controlId !== "razer-pad.fan") return "Unknown control.";
    const v = String(value);
    const r = await env.helper("pad", [v]);
    if (r.code !== 0) return r.out.trim() || "The helper refused the change.";
    lastSet = v;
    return null;
  },
};
export function __resetPadForTests(): void { lastSet = "auto"; }
