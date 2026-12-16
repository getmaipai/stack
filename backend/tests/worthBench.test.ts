// WORTH-BENCH-01: the mail_worth bench, checked with scripted classifiers. Nothing here talks to a daemon or an engine.
import { expect, test } from "bun:test";
import { CASES, LABELS, runBench, score, type BenchRow, type WorthLabel } from "@/../scripts/worthBench";

const perLabel = (want: WorthLabel) => CASES.filter((item) => item.want === want);

test("holds thirty cases, ten per label", () => {
  expect(CASES).toHaveLength(30);
  for (const label of LABELS) expect(perLabel(label)).toHaveLength(10);
});

test("every case has text and a wanted label", () => {
  for (const item of CASES) {
    expect(item.text.length).toBeGreaterThan(0);
    expect(LABELS).toContain(item.want);
  }
});

test("names come from the allowed five and addresses stay on example.com", () => {
  const names = new Set(["alfred", "nova", "sage", "pippa", "rover"]);
  for (const item of CASES) {
    const sender = /^From: ([a-z]+)@example\.com$/m.exec(item.text);
    expect(sender).not.toBeNull();
    expect(names.has(sender![1]!)).toBe(true);
  }
});

test("runBench asks every case once per repeat", async () => {
  let calls = 0;
  const rows = await runBench(() => { calls += 1; return "digest"; }, 4);
  expect(calls).toBe(30 * 4);
  expect(rows).toHaveLength(120);
});

test("a classifier that always says digest scores digest share one and accuracy one third", async () => {
  const report = score(await runBench(() => "digest"));
  for (const label of LABELS) {
    expect(report.byWant[label].total).toBe(30);
    expect(report.byWant[label].digest).toBe(1);
    expect(report.byWant[label].alert).toBe(0);
    expect(report.byWant[label].silent).toBe(0);
    expect(report.byWant[label].error).toBe(0);
  }
  expect(report.accuracy).toBeCloseTo(1 / 3, 10);
});

test("a throwing classifier counts as error", async () => {
  const report = score(await runBench(() => { throw new Error("engine down"); }));
  for (const label of LABELS) {
    expect(report.byWant[label].error).toBe(1);
    expect(report.byWant[label].alert).toBe(0);
  }
  expect(report.accuracy).toBe(0);
});

test("mixed answers split across labels and keep shares summing to one", async () => {
  const answers: string[] = ["alert", "digest", "silent", "error"];
  let index = 0;
  const report = score(await runBench(() => answers[index++ % answers.length]!));
  for (const label of LABELS) {
    const group = report.byWant[label];
    expect(group.alert + group.digest + group.silent + group.error).toBeCloseTo(1, 10);
  }
  expect(report.accuracy).toBeGreaterThan(0);
  expect(report.accuracy).toBeLessThan(1);
});

test("score keeps no case text in its output", () => {
  const rows: BenchRow[] = [{ want: "alert", got: "alert" }, { want: "digest", got: "error" }];
  const printed = JSON.stringify(score(rows));
  expect(printed.includes("From:")).toBe(false);
  expect(JSON.parse(printed)).toEqual({
    accuracy: 0.5,
    byWant: {
      alert: { total: 1, alert: 1, digest: 0, silent: 0, error: 0 },
      digest: { total: 1, alert: 0, digest: 0, silent: 0, error: 1 },
      silent: { total: 0, alert: 0, digest: 0, silent: 0, error: 0 },
    },
  });
});

test("fewer than three repeats throws a sentence saying what to do", async () => {
  await expect(runBench(() => "silent", 2)).rejects.toThrow(/at least three times/i);
});