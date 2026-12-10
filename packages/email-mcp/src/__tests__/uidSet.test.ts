import { describe, expect, it } from "vitest";
import { uidSets } from "../uidSet.js";

describe("uidSets", () => {
  it("returns nothing for no UIDs", () => {
    expect(uidSets([])).toEqual([]);
  });

  it("keeps singles and pairs as a plain list", () => {
    expect(uidSets([101, 102])).toEqual(["101,102"]);
    expect(uidSets([7])).toEqual(["7"]);
  });

  it("writes runs of three or more as a range", () => {
    expect(uidSets([1, 2, 3, 4, 9, 11, 12])).toEqual(["1:4,9,11,12"]);
  });

  it("sorts and de-duplicates", () => {
    expect(uidSets([5, 3, 4, 3])).toEqual(["3:5"]);
  });

  it("splits into sets that each fit the length limit", () => {
    const uids = Array.from({ length: 500 }, (_, i) => i * 2 + 1); // no runs
    const sets = uidSets(uids, 100);
    expect(sets.length).toBeGreaterThan(1);
    for (const set of sets) expect(set.length).toBeLessThanOrEqual(100);
    expect(sets.join(",").split(",").map(Number)).toEqual(uids);
  });
});
