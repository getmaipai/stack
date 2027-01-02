// The one loader of the request limits. The numbers are the spec record service-wall.json; nothing else repeats them.
import wall from "@maipai/spec/vocab/service-wall.json";

export const limits = wall.services.youtube;
export const min_interval_ms = (limits as typeof limits & { min_interval_ms?: number }).min_interval_ms ?? 2000;
export const exit_share = (limits as typeof limits & { exit_share: number }).exit_share;
export const health_window_hours = (limits as typeof limits & { health_window_hours: number }).health_window_hours;

// The wall is built for these scopes only; a record that asks for others needs code, not a silent guess.
if (limits.stop_scope !== "exit" || limits.cap_scope !== "household") throw new Error("The service-wall record asks for a scope this Stack does not have. Update the Stack before using this spec version.");
