// Pause, resume and stop for downloads: pause aborts the transfer and keeps the job (state paused), resume runs it again on a fresh signal, stop discards the partial files.
import { beforeEach, expect, test } from "bun:test";
import { __resetJobsForTests, cancelJob, createJob, finishJob, getJob, isPausableJob, jobSignal, listJobs, pauseJob, registerJobRunner, registerPausableJob, resumeJob, submitJob, updateJob } from "@/lib/jobs";

beforeEach(() => __resetJobsForTests());

test("pause aborts the download signal and keeps the job as paused; late progress and a late failure are ignored", () => {
  const job = createJob({ kind: "model.install", totalBytes: 100, status: "downloading" });
  registerPausableJob(job.id, { resume: () => {}, discard: () => {} });
  const signal = jobSignal(job.id)!;
  updateJob(job.id, { completedBytes: 40 });
  expect(pauseJob(job.id)?.state).toBe("paused");
  expect(signal.aborted).toBe(true);
  expect(updateJob(job.id, { completedBytes: 60 })).toBeNull();
  expect(finishJob(job.id, { ok: false, reason: "aborted" })).toBeNull();
  expect(getJob(job.id)).toMatchObject({ state: "paused", completedBytes: 40 });
  expect(listJobs().some((j) => j.id === job.id)).toBe(true);
});

test("resume arms a fresh signal, runs the job again and the job reports progress again", () => {
  let resumed = 0;
  const job = createJob({ kind: "model.install", totalBytes: 100 });
  registerPausableJob(job.id, { resume: () => { resumed += 1; }, discard: () => {} });
  pauseJob(job.id);
  expect(resumeJob(job.id)?.state).toBe("running");
  expect(resumed).toBe(1);
  expect(jobSignal(job.id)?.aborted).toBe(false);
  expect(updateJob(job.id, { completedBytes: 70 })?.percent).toBe(70);
  expect(finishJob(job.id, { ok: true })?.state).toBe("done");
});

test("stop works on a running and on a paused download and discards the partial files once", () => {
  let discarded = 0;
  const running = createJob({ kind: "model.install" });
  registerPausableJob(running.id, { resume: () => {}, discard: () => { discarded += 1; } });
  expect(cancelJob(running.id)?.state).toBe("cancelled");
  const paused = createJob({ kind: "model.install" });
  registerPausableJob(paused.id, { resume: () => {}, discard: () => { discarded += 1; } });
  pauseJob(paused.id);
  expect(cancelJob(paused.id)?.state).toBe("cancelled");
  expect(cancelJob(paused.id)?.state).toBe("cancelled");
  expect(discarded).toBe(2);
});

test("only registered downloads can be paused", () => {
  const job = createJob({ kind: "engine.install" });
  expect(isPausableJob(job.id)).toBe(false);
  expect(pauseJob(job.id)?.state).toBe("running");
});

test("cancel after fast resume still aborts", async () => {
  let rejectOld: (error: Error) => void = () => {};
  registerJobRunner("dl.race", () => new Promise((_resolve, reject) => { rejectOld = reject; }));
  const submitted = submitJob({ kind: "dl.race" });
  if ("refused" in submitted) throw new Error(submitted.reason);
  const id = submitted.job.id;
  await Promise.resolve();
  registerPausableJob(id, { resume: () => {}, discard: () => {} });
  pauseJob(id);
  resumeJob(id);
  const fresh = jobSignal(id)!;
  rejectOld(new Error("aborted"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(jobSignal(id)).toBe(fresh);
  cancelJob(id);
  expect(fresh.aborted).toBe(true);
});
