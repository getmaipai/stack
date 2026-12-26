/** In-memory egress receipts. Counts only, grouped by local day, route and purpose. */
export interface EgressUsageCount {
  requests: number;
  bytesIn: number;
  bytesOut: number;
  failures: number;
  last_used: string;
}

export type EgressUsage = { days: Record<string, Record<string, Record<string, EgressUsageCount>>> };

const DAY_LIMIT = 14;
let days: EgressUsage["days"] = {};

function localDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function recordEgress(input: { route: string; purpose: string; bytesIn?: number; bytesOut?: number; failed?: boolean; countRequest?: boolean }): void {
  const now = new Date();
  const day = localDay(now);
  const route = days[day] ?? (days[day] = {});
  const purpose = route[input.route] ?? (route[input.route] = {});
  const count = purpose[input.purpose] ?? (purpose[input.purpose] = { requests: 0, bytesIn: 0, bytesOut: 0, failures: 0, last_used: now.toISOString() });
  if (input.countRequest !== false) count.requests += 1;
  count.bytesIn += input.bytesIn ?? 0;
  count.bytesOut += input.bytesOut ?? 0;
  if (input.failed) count.failures += 1;
  count.last_used = now.toISOString();
  const keep = Object.keys(days).sort().slice(-DAY_LIMIT);
  days = Object.fromEntries(keep.map((key) => [key, days[key]!])) as EgressUsage["days"];
}

export function egressUsage(): EgressUsage {
  return JSON.parse(JSON.stringify({ days })) as EgressUsage;
}

export function __resetUsageForTests(): void {
  days = {};
}
