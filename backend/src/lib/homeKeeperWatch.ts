// HOME-KEEPER-01: tells the Stack's admin when the Home on this computer is down. The Home keeper (a root service that Home
// installs) writes typed values to a status file; this only reads it and keeps one Health item per condition, which the
// notification engine turns into one message per change. Nothing here restarts or changes Home.
import { readFileSync } from "@/lib/fs";
import { z } from "zod";
import { raise, resolve } from "@/lib/health";

const DEFAULT_STATUS = "/usr/local/var/maipai-home-keeper/status.json";
const SILENT_AFTER_S = 120;
const POLL_MS = 30_000;

const Status = z.object({
  heartbeat: z.number(),
  state: z.enum(["ok", "down", "repairing", "repaired", "needs_you"]),
  downSince: z.number().nullable(),
  result: z.string().nullable(),
});

const WHY: Record<string, string> = {
  port_held: "Another program is using Home's port.",
  schema_ahead: "The installed version cannot read your data.",
  no_matching_tag: "The installed version cannot read your data, and no published version that can was found.",
  copy_unverified: "A safe copy of your data could not be made, so nothing was changed.",
  install_failed: "Installing a version that can read your data did not work.",
  still_down: "Restarting it did not help.",
};

const clock = (seconds: number | null): string => seconds === null ? "an unknown time"
  : new Date(seconds * 1000).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const fix = { label: "Open Health", action: "open_screen" as const, screen: "health" };

/** One read of the status file. A missing file means no keeper on this computer; a half written one is read next time. */
export function checkHomeKeeper(path: string = DEFAULT_STATUS, nowSeconds = Math.floor(Date.now() / 1000)): void {
  let status: z.infer<typeof Status>;
  try { status = Status.parse(JSON.parse(readFileSync(path, "utf8"))); } catch { return; }
  if (nowSeconds - status.heartbeat > SILENT_AFTER_S) {
    raise({ code: "home-keeper.silent", severity: "warning", title: "The Home keeper is not running", text: "Nothing is watching whether MaiPai Home stays up. Run the Home installer again.", cause: "Its status has not changed for more than two minutes.", fix });
    return;
  }
  resolve("home-keeper.silent");
  const at = clock(status.downSince);
  if (status.state === "down" || status.state === "repairing") {
    raise({ code: "home-keeper.down", severity: "error", title: `MaiPai Home stopped answering at ${at}`, text: `MaiPai Home stopped answering at ${at}. The Home keeper is restarting it.`, cause: "Home did not answer three checks in a row.", fix });
  } else if (status.state === "needs_you") {
    raise({ code: "home-keeper.needs-you", severity: "error", title: `MaiPai Home could not be repaired`, text: `MaiPai Home stopped answering at ${at}. ${WHY[status.result ?? ""] ?? WHY.still_down} Nothing was deleted. Run the Home installer again, or read the install log.`, cause: WHY[status.result ?? ""] ?? "Restarting it did not help.", fix });
  } else {
    resolve("home-keeper.down");
    resolve("home-keeper.needs-you");
  }
}

export function startHomeKeeperWatch(): () => void {
  const timer = setInterval(() => checkHomeKeeper(), POLL_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
