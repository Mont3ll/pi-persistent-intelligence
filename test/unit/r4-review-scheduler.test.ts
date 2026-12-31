import { expect, test } from "bun:test";
import { createReviewScheduler } from "../../src/review-scheduler";

test("immediate agentEnd after idle startup still drains the new turn", async () => {
  const schedule = createReviewScheduler();
  const pending: string[] = [];
  const scans: string[] = [];
  const scan = async () => { scans.push(pending.shift() ?? "idle"); };
  const startup = schedule(scan);
  await Promise.resolve();
  expect(scans).toEqual(["idle"]);
  pending.push("turn");
  await Promise.all([startup, schedule(scan)]);
  expect(scans).toEqual(["idle", "turn"]);
});

test("busy review preserves each checkpoint in order across a failure", async () => {
  const schedule = createReviewScheduler();
  const seen: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = schedule(async () => { seen.push(1); await gate; throw Error("fixture"); });
  const second = schedule(async () => { seen.push(2); });
  const third = schedule(async () => { seen.push(3); });
  await Promise.resolve();
  expect(seen).toEqual([1]);
  release();
  await expect(first).rejects.toThrow();
  await Promise.all([second, third]);
  expect(seen).toEqual([1, 2, 3]);
});
