// The one governor for the voice role, fed by the stack.voice.delivery.* settings.
import { settingValues } from "@/settings";
import { DeliveryGovernor, loadPerCore, type DeliveryConfig } from "@/lib/ttsDelivery";

export function ttsDeliveryConfig(): DeliveryConfig {
  const v = settingValues();
  const num = (key: string, fallback: number) => typeof v[`stack.voice.delivery.${key}`] === "number" ? v[`stack.voice.delivery.${key}`] as number : fallback;
  return { adaptive: v["stack.voice.delivery.adaptive"] !== false, rtfHigh: num("rtf_high", 0.7), rtfLow: num("rtf_low", 0.5), loadHigh: num("load_high", 0.8), loadLow: num("load_low", 0.6), calmUtterances: num("calm_utterances", 3), prerollMs: num("preroll_ms", 300) };
}

let loadSource: () => number = loadPerCore;
export const ttsDelivery = new DeliveryGovernor(ttsDeliveryConfig, () => loadSource());

/** Tests only. The governor reads the machine's load average and the real time a reply took, so a busy machine (a full suite, other jobs) flipped
 * the one shared governor to buffered and a later speech test saw pre-roll bytes. The test preload calls this before every test: a quiet machine, fresh state. */
export function __pinTtsDeliveryForTests(load: (() => number) | null = () => 0): void {
  loadSource = load ?? loadPerCore;
  ttsDelivery.reset();
}
