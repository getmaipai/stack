import { expect, test } from "bun:test";

test("preload blocks signals to process groups and init without calling the real kill", () => {
  for (const pid of [-1, 0, 1]) {
    expect(() => process.kill(pid, "SIGTERM")).toThrow(`blocked unsafe process.kill pid ${pid}`);
  }
  expect(() => process.kill(-1, 0)).not.toThrow();
});
