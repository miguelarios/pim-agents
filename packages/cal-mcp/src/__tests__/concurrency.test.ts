import { describe, expect, it } from "vitest";
import { Limiter, inOrder } from "../services/concurrency.js";

describe("Limiter", () => {
  it("runs at most max tasks at a time, starting them in order", async () => {
    const limiter = new Limiter(2);
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const results = await Promise.all(
      [30, 5, 5, 5, 5].map((ms, i) =>
        limiter.run(async () => {
          started.push(i);
          peak = Math.max(peak, ++running);
          await new Promise((resolve) => setTimeout(resolve, ms));
          running--;
          return i;
        }),
      ),
    );
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it("frees the slot of a task that failed", async () => {
    const limiter = new Limiter(1);
    await expect(limiter.run(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await limiter.run(async () => "next")).toBe("next");
  });
});

describe("inOrder", () => {
  it("throws the first failure in order, not in time", async () => {
    const slow = new Promise((_, reject) => setTimeout(() => reject(new Error("first")), 10));
    await expect(inOrder([slow, Promise.reject(new Error("second"))])).rejects.toThrow("first");
  });

  it("does not wait for work after the first failure", async () => {
    const never = new Promise(() => {});
    await expect(inOrder([Promise.reject(new Error("first")), never])).rejects.toThrow("first");
  });
});
