// MODES-STACK-02: the runtime wiring for the per-feature mode records. The
// switch is the real Home mode swap: chat and coding share it, so going to Max
// runs the Home mode transaction and waits for it to settle instead of trusting
// the moment the command was sent. The tick releases a Max nobody touched.
import { configureFeatureModes, tickFeatureModes, type MaxSwitch } from "@/lib/featureModes";
import { homeModeView, switchHomeMode, type HomeMode } from "@/lib/homeMode";

const POLL_MS = 500, MAX_WAIT_MS = 10 * 60_000, TICK_MS = 30_000;
const SWITCH_FAILED = "The Stack could not switch modes.";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sleep = () => new Promise<void>((resolve) => { setTimeout(resolve, POLL_MS); });

/** Runs the Home mode transaction and waits for it to settle. A transaction
 * still running (a switch Home asked for itself) is waited for too; a failed
 * one answers with its own reason. */
async function moveTo(next: HomeMode): Promise<void> {
  try {
    await switchHomeMode(next);
  } catch (err) {
    // Already running that mode is the outcome we asked for, not a failure.
    if (homeModeView().mode !== next) throw new Error(message(err) || SWITCH_FAILED);
  }
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    const view = homeModeView();
    if (view.state === "failed") throw new Error(view.reason ?? SWITCH_FAILED);
    if (view.state === "stable") return;
    if (Date.now() >= deadline) throw new Error(view.reason ?? SWITCH_FAILED);
    await sleep();
  }
}

/** Starts the feature mode records: the shared coding swap behind chat and
 * coding, plus the release tick. Returns the stop function for shutdown. */
export function startFeatureModes(): () => void {
  const swap: MaxSwitch = { toMax: () => moveTo("coding"), toNormal: () => moveTo("normal") };
  configureFeatureModes({
    now: Date.now,
    switchers: { chat: swap, coding: swap },
    realMode: () => (homeModeView().mode === "coding" ? "max" : "normal"),
  });
  const timer = setInterval(() => { void tickFeatureModes(); }, TICK_MS);
  timer.unref?.();
  return () => { clearInterval(timer); };
}
