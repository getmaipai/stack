import type { HealthItem } from "./api";

/** Needs attention = every item that is not `info`: the one rule the headline, the sidebar pill and the Health list share. */
export const needsAttention = (items: readonly HealthItem[]): HealthItem[] => items.filter((item) => item.severity !== "info");
/** Good to know: shown as a quiet badge and a quiet list, never counted as a problem. */
export const goodToKnow = (items: readonly HealthItem[]): HealthItem[] => items.filter((item) => item.severity === "info");
