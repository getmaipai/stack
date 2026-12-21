import { expect, test } from "bun:test";
import { guardKill } from "./helpers/killGuard";

// The real process.kill is never involved: a broken guard must fail here, not signal anything.
test("the kill guard blocks init and whole-group pids, with or without a signal", () => {
  const sent: Array<[number, unknown]> = [];
  const kill = guardKill(((pid: number, signal?: unknown) => { sent.push([pid, signal]); return true; }) as typeof process.kill);
  for (const pid of [-1, 0, 1]) {
    expect(() => kill(pid, "SIGTERM")).toThrow(`blocked unsafe process.kill pid ${pid}`);
    expect(() => kill(pid)).toThrow(`blocked unsafe process.kill pid ${pid}`);
  }
  kill(-1, 0); kill(4242, "SIGTERM"); kill(-4242, "SIGKILL");
  expect(sent).toEqual([[-1, 0], [4242, "SIGTERM"], [-4242, "SIGKILL"]]);
});
