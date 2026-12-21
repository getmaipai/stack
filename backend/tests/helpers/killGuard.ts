// A test run must never signal pid -1 (every process of the user), 0 (the runner's
// own group) or 1 (launchd). On 2026-12-21 one did and took the engine service down.
// Signal 0 only probes. An omitted signal means SIGTERM, so it is blocked too.
export function guardKill(real: typeof process.kill): typeof process.kill {
  return ((pid: number, signal?: number | NodeJS.Signals) => {
    if (signal !== 0 && (pid === -1 || pid === 0 || pid === 1)) throw new Error(`blocked unsafe process.kill pid ${pid}`);
    return real(pid, signal);
  }) as typeof process.kill;
}
