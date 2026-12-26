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

  describe("when the server refuses several at once", () => {
    /** A server that turns away anything over `most` at a time. */
    const server = (most: number) => {
      const seen = { running: 0, refused: 0, sent: 0 };
      const work = async (i: number) => {
        seen.sent++;
        if (seen.running >= most) {
          seen.refused++;
          throw new Error("too many");
        }
        seen.running++;
        await later(3);
        seen.running--;
        return i * 10;
      };
      return { seen, work };
    };
    const tooMany = (error: unknown) => (error as Error).message === "too many";

    it.each([1, 2])(
      "does the refused ones again, one at a time (server takes %i)",
      async (most) => {
        const { seen, work } = server(most);
        expect(await mapInOrder([0, 1, 2, 3, 4, 5], 3, work, tooMany)).toEqual([
          0, 10, 20, 30, 40, 50,
        ]);
        expect(seen.refused).toBeGreaterThan(0);
        expect(seen.sent).toBe(6 + seen.refused);
      },
    );

    it("gives up on an item that is refused on its own", async () => {
      let sent = 0;
      const run = mapInOrder(
        [0, 1, 2, 3],
        3,
        async () => {
          sent++;
          throw new Error("too many");
        },
        tooMany,
      );
      await expect(run).rejects.toThrow("too many");
      expect(sent).toBe(4); // three together, then the first again
    });

    it("does not repeat any other failure", async () => {
      let sent = 0;
      const run = mapInOrder(
        [0, 1],
        2,
        async () => {
          sent++;
          throw new Error("gone");
        },
        tooMany,
      );
      await expect(run).rejects.toThrow("gone");
      expect(sent).toBe(2);
    });
  });
});
