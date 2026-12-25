import { describe, expect, it } from "vitest";
import { mapInOrder } from "../services/concurrency.js";

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("mapInOrder", () => {
  it("runs at most `limit` at a time, with starts and results in order", async () => {
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const results = await mapInOrder([30, 5, 1, 5, 5], 2, async (ms) => {
      const i = started.push(ms) - 1;
      peak = Math.max(peak, ++running);
      await later(ms);
      running--;
      return i;
    });
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(started).toEqual([30, 5, 1, 5, 5]);
    expect(peak).toBe(2);
  });

  it("throws the first failure in order, not in time, and starts nothing after it", async () => {
    const started: number[] = [];
    const run = mapInOrder([0, 1, 2, 3, 4], 3, async (i) => {
      started.push(i);
      if (i === 1) await later(10);
      if (i > 0) throw new Error(`${i} failed`);
    });
    await expect(run).rejects.toThrow("1 failed");
    await later(5);
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it("does not wait for work after the first failure", async () => {
    const run = mapInOrder([0, 1], 2, (i) =>
      i === 0 ? Promise.reject(new Error("first")) : new Promise(() => {}),
    );
    await expect(run).rejects.toThrow("first");
  });

  it("takes an empty list", async () => {
    expect(await mapInOrder([], 3, async () => 1)).toEqual([]);
  });
});
