// ACTIVITY-01. The Activity read: running work with time left from the Stack's own numbers, the line with its reasons, recent results, the Adult lock,
// engines and the computer, and the route serving the spec shape.
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { StackActivity } from "@maipai/spec/stack/ts/stack-activity.js";
import { __resetHealthForTests, raise } from "@/lib/health";
import { __resetJobsForTests, createJob, finishJob, registerJobRunner, submitJob, updateJob } from "@/lib/jobs";
import { PODCAST_ADS_SOURCE, sourceOfRequest, withJobSource } from "@/lib/jobSource";
import { __resetGovernorForTests, __setGovernorTuningForTestsOnly } from "@/lib/governor";
import { __resetMemoryStateForTests, setMemoryLevel } from "@/lib/memoryState";
import { activityLabel, activityNow, etaSeconds } from "@/lib/activity";

const GB = 1_000_000_000;
beforeEach(() => {
  __resetHealthForTests(); __resetJobsForTests(); __resetGovernorForTests();
  __setGovernorTuningForTestsOnly({ totalMemoryBytes: 64 * GB, freeMemoryBytes: 40 * GB, tier: "p64" });
  __resetMemoryStateForTests();
});

describe("ACTIVITY-01", () => {
  test("idle: nothing running or waiting, the spec shape, and the route serves it", async () => {
    const idle = activityNow();
    expect(idle.running).toEqual([]); expect(idle.queued).toEqual([]); expect(idle.recent).toEqual([]);
    expect(idle.health).toBe("ok"); expect(idle.needs_attention).toBe(0);
    expect(idle.computer.memory).toMatchObject({ total_bytes: 64 * GB, pressure: "normal" });
    const response = await app.request("/stack/v1/activity");
    expect(response.status).toBe(200);
    expect(StackActivity.safeParse(await response.json()).success).toBe(true);
  });

  test("a running job shows percent and a time left worked out from its own pace", () => {
    const job = createJob({ kind: "video.generate", role: "video", status: "starting", input: { model: "ltx-video" } });
    updateJob(job.id, { percent: 40 });
    const now = Date.now() + 300_000;
    const a = activityNow(false, now);
    expect(a.running).toHaveLength(1);
    expect(a.running[0]).toMatchObject({ id: job.id, label: "Video generation", model: "ltx-video", state: "running", percent: 40, elapsed_s: 300, eta_s: 450, can_cancel: true });
    expect(a.queued).toEqual([]);
  });

  test("no made-up time: under 5 percent or no pace gives null; a download uses bytes and speed", () => {
    expect(etaSeconds({ percent: 3, completedBytes: 0, totalBytes: 0, bytesPerSecond: undefined }, 60)).toBeNull();
    expect(etaSeconds({ percent: 0, completedBytes: 0, totalBytes: 0, bytesPerSecond: undefined }, null)).toBeNull();
    expect(etaSeconds({ percent: 50, completedBytes: 2 * GB, totalBytes: 4 * GB, bytesPerSecond: 10_000_000 }, 10)).toBe(200);
    const job = createJob({ kind: "model.install", role: "chat", totalBytes: 4 * GB, status: "downloading", input: { model: "qwen3-8b" } });
    updateJob(job.id, { completedBytes: GB, bytesPerSecond: 10_000_000 });
    const item = activityNow().running[0]!;
    expect(item).toMatchObject({ label: "Download", eta_s: 300, percent: 25 });
  });

  test("a queued job waits in line order with a plain reason", () => {
    createJob({ kind: "image.generate", role: "image", state: "queued", status: "queued", position: 1, input: { model: "flux-schnell" } });
    createJob({ kind: "image.generate", role: "image", state: "queued", status: "queued", position: 2 });
    const a = activityNow();
    expect(a.queued.map((i) => i.position)).toEqual([1, 2]);
    expect(a.queued[0]).toMatchObject({ label: "Picture", percent: null, eta_s: null, started_at: null, can_cancel: true });
    expect(a.queued[0]!.waiting_reason).toMatch(/turn|ahead/);
    expect(a.queued[1]!.waiting_reason).toMatch(/1 job ahead/);
    setMemoryLevel("critical");
    expect(activityNow().queued[0]!.waiting_reason).toBe("Waiting for enough memory on this computer.");
  });

  test("finished work lists newest first with a plain outcome and no controls", () => {
    const ok = createJob({ kind: "image.generate", role: "image", status: "starting" });
    finishJob(ok.id, { ok: true });
    const bad = createJob({ kind: "video.generate", role: "video", status: "starting" });
    finishJob(bad.id, { ok: false, reason: "The video engine ran out of memory." });
    const a = activityNow();
    expect(a.running).toEqual([]);
    expect(a.recent).toHaveLength(2);
    expect(a.recent.every((i) => !i.can_cancel && !i.can_pause)).toBe(true);
    expect(a.recent.find((i) => i.id === ok.id)!.outcome).toMatch(/^Finished/);
    expect(a.recent.find((i) => i.id === bad.id)).toMatchObject({ state: "failed", outcome: "The video engine ran out of memory." });
  });

  test("ACTIVITY-02: a job says its tier and which app asked; an adult job says neither", () => {
    registerJobRunner("test.slow", () => new Promise(() => {}));
    const home = withJobSource("MaiPai Home", () => submitJob({ caller: "dev", kind: "test.slow", role: "video", input: { tier: "boost" } }));
    const keyed = withJobSource("Notes app", () => submitJob({ caller: "dev", kind: "test.slow", role: "video", input: {} }));
    const ads = submitJob({ caller: "dev", source: PODCAST_ADS_SOURCE, kind: "test.slow", role: "video", input: {} });
    const adult = withJobSource("MaiPai Home", () => submitJob({ caller: "dev", kind: "test.slow", role: "video", input: { audience: "adult", tier: "max" } }));
    for (const r of [home, keyed, ads, adult]) expect("job" in r).toBe(true);
    const items = [...activityNow(false).running, ...activityNow(false).queued];
    const by = (r: typeof home) => items.find((i) => i.id === (r as { job: { id: string } }).job.id)!;
    expect(by(home)).toMatchObject({ detail: "Boost", source: "MaiPai Home" });
    expect(by(keyed)).toMatchObject({ detail: null, source: "Notes app" });
    expect(by(ads)).toMatchObject({ source: "Podcast ads" });
    expect(by(adult)).toMatchObject({ detail: null, source: null });
    expect(activityNow(true).running.concat(activityNow(true).queued).find((i) => i.id === (adult as { job: { id: string } }).job.id)).toMatchObject({ detail: "Max", source: "MaiPai Home" });
  });

  test("ACTIVITY-02: Home names its feature in a header, only with Home's token, and only as a plain label", () => {
    const token = "t".repeat(40); process.env.STACK_HOME_VIEW_TOKEN = token;
    const of = (headers: Record<string, string>) => sourceOfRequest(new Request("http://127.0.0.1/x"), (n) => headers[n.toLowerCase()]);
    expect(of({ "x-maipai-home-token": token, "x-maipai-feature": "Podcasts" })).toBe("MaiPai Home: Podcasts");
    expect(of({ "x-maipai-home-token": token })).toBe("MaiPai Home");
    expect(of({ "x-maipai-home-token": token, "x-maipai-feature": "<script>" })).toBe("MaiPai Home");
    expect(of({ "x-maipai-feature": "Podcasts" })).toBeNull();
    delete process.env.STACK_HOME_VIEW_TOKEN;
  });

  test("an adult job shows kind, state and percent and nothing it is making, unless Home asks for the full view", () => {
    const job = createJob({ kind: "image.generate", role: "image", status: "secret prompt text", input: { audience: "adult", model: "private-model", prompt: "secret prompt text" } });
    updateJob(job.id, { percent: 20 });
    const redacted = activityNow(false).running[0]!;
    expect(redacted).toMatchObject({ id: job.id, label: "Picture", percent: 20, model: null });
    expect(JSON.stringify(activityNow(false))).not.toMatch(/secret|private-model/);
    expect(activityNow(true).running[0]!.model).toBe("private-model");
  });

  test("a problem on the list shows in the count and the headline word", () => {
    raise({ code: "engine.crashed.chat", severity: "error", title: "The chat engine crashed", text: "It ran out of memory.", cause: "out of memory", fix: { label: "Restart engine", action: "restart_engine" } } as never);
    const a = activityNow();
    expect(a.needs_attention).toBe(1);
    expect(a.health).toBe("down");
  });

  test("labels are plain words", () => {
    expect(activityLabel({ kind: "media.transcode", input: null })).toBe("Media work");
    expect(activityLabel({ kind: "engine.install", input: null })).toBe("Download");
    expect(activityLabel({ kind: "make", input: { job: "song" } })).toBe("Make a song");
    expect(activityLabel({ kind: "some_new.kind", input: null })).toBe("Some new kind");
  });
});
