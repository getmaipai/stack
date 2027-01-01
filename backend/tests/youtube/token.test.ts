import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { rmSync } from "@/lib/fs";
import { dataDir } from "@/lib/paths";
import { __resetRelayForTests, startRelay } from "@/egress/relay";
import { addFixtureHost, resetFixtureHosts } from "@/egress/serviceWall/hosts";
import { resetServiceWallForTests, serviceWall } from "@/egress/serviceWall/wall";
import { YouTubeTokenProvider, type TokenProcess } from "@/youtube/tokenProvider";
describe("YouTube token provider", () => {
 // Stops are saved to disk, so another file in the same run may leave the wall stopped.
 beforeEach(() => { resetServiceWallForTests(); rmSync(join(dataDir, "service-wall.json"), { force: true }); resetServiceWallForTests(); });
 test("starts on demand, caches, and restarts a dead process", async () => {
  let starts = 0; const procs: Array<{ live: boolean; proc: TokenProcess }> = [];
  const provider = new YouTubeTokenProvider(async () => { starts++; const state = { live: true, proc: null as any }; state.proc = { mint: async (id: string) => `token-${starts}-${id}`, alive: () => state.live, stop: async () => { state.live = false; } }; procs.push(state); return state.proc; }, "direct", "direct");
  expect(await provider.mint("v")).toBe("token-1-v"); expect(await provider.mint("v")).toBe("token-1-v");
  procs[0]!.live = false; provider.invalidate("v"); expect(await provider.mint("v")).toBe("token-2-v"); expect(starts).toBe(2); await provider.stop();
 });
 test("counts three dead processes and then errors", async () => {
  let starts = 0;
  const provider = new YouTubeTokenProvider(async () => { starts++; return { mint: async (_id: string) => "", alive: () => false, stop: async () => {} }; }, "direct", "direct");
  await expect(provider.mint("v")).rejects.toThrow("empty token");
  for (let i = 0; i < 2; i++) { await expect(provider.mint("v")).rejects.toThrow("empty token"); }
  await expect(provider.mint("v")).rejects.toThrow("repeated crashes");
  expect(starts).toBe(3); await provider.stop();
 });
 test("the process's requests go through the relay and the limiter counts them", async () => {
  await __resetRelayForTests(); resetServiceWallForTests(); addFixtureHost("token.fixture.invalid");
  const relay = await startRelay({ allowPrivate: true });
  const count = (): number => (serviceWall() as any).state.counts.reduce((sum: number, b: { n: number }) => sum + b.n, 0);
  const provider = new YouTubeTokenProvider(async (env) => ({ mint: async () => String((await fetch("http://token.fixture.invalid/", { proxy: env.HTTP_PROXY })).status), alive: () => true, stop: async () => {} }), "direct", "direct");
  try {
   const before = count(); await provider.mint("v"); expect(count()).toBe(before + 1);
   serviceWall().reportBlock("youtube", "direct", "bot_check");
   await expect(provider.mint("w")).rejects.toThrow("stop");
  } finally { await provider.stop(); await relay.stop(); resetFixtureHosts(); resetServiceWallForTests(); }
 });
});
