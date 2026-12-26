import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteCachedObject,
  getCachedObject,
  moveCachedCalendar,
  purgeCachedCalendar,
  setCachedObject,
  setCachedObjects,
} from "../services/urlCache.js";

// The cache is a real file under XDG_CACHE_HOME; point it at a temp dir so
// these tests never touch the developer's own cache.
let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "cal-mcp-cache-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("urlCache basics", () => {
  it("round-trips an entry", () => {
    setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics", etag: "e1" });
    expect(getCachedObject("mailbox/Work", "evt-1")).toEqual({
      url: "/caldav/work/evt-1.ics",
      etag: "e1",
    });
  });

  it("returns null for anything it has not seen", () => {
    expect(getCachedObject("mailbox/Work", "nope")).toBeNull();
    deleteCachedObject("mailbox/Work", "nope");
  });
});

describe("setCachedObjects", () => {
  const file = () => join(cacheDir, "cal-mcp", "urls.json");
  const LONG_AGO = new Date("2020-01-01T00:00:00Z");
  /** Whether `act` wrote the cache file, told by a backdated mtime. */
  const writes = (act: () => void): boolean => {
    utimesSync(file(), LONG_AGO, LONG_AGO);
    act();
    return statSync(file()).mtimeMs !== LONG_AGO.getTime();
  };

  it("leaves the same file as filing the entries one at a time", () => {
    const listing: Array<[string, { url: string; etag?: string }]> = [
      ["evt-2", { url: "/new/evt-2.ics", etag: "e2" }],
      ["evt-3", { url: "/evt-3.ics" }],
      ["evt-1", { url: "/evt-1.ics", etag: "changed" }],
    ];
    const seed = () => {
      setCachedObject("mailbox/Other", "x", { url: "/x.ics" });
      setCachedObject("mailbox/Work", "evt-1", { url: "/evt-1.ics", etag: "e1" });
      setCachedObject("mailbox/Work", "gone", { url: "/gone.ics", etag: "g" });
    };
    seed();
    for (const [uid, obj] of listing) setCachedObject("mailbox/Work", uid, obj);
    const oneByOne = readFileSync(file(), "utf8");

    rmSync(file());
    seed();
    setCachedObjects("mailbox/Work", new Map(listing));
    expect(readFileSync(file(), "utf8")).toBe(oneByOne);
  });

  it("does not rewrite the file when every entry is already there", () => {
    const objects = new Map([
      ["evt-1", { url: "/a.ics", etag: "e1" }],
      ["evt-2", { url: "/b.ics", etag: undefined }],
    ]);
    setCachedObjects("mailbox/Work", objects);
    expect(writes(() => setCachedObjects("mailbox/Work", objects))).toBe(false);
    expect(writes(() => setCachedObjects("mailbox/Work", new Map()))).toBe(false);
  });

  it("rewrites it when only an etag, or only a URL, changed", () => {
    const one = (obj: { url: string; etag?: string }) => new Map([["evt-1", obj]]);
    setCachedObjects("mailbox/Work", one({ url: "/a.ics", etag: "e1" }));
    expect(writes(() => setCachedObjects("mailbox/Work", one({ url: "/a.ics", etag: "e2" })))).toBe(
      true,
    );
    expect(writes(() => setCachedObjects("mailbox/Work", one({ url: "/b.ics", etag: "e2" })))).toBe(
      true,
    );
    expect(getCachedObject("mailbox/Work", "evt-1")).toEqual({ url: "/b.ics", etag: "e2" });
  });

  it("keeps what another process wrote since the last call", () => {
    setCachedObjects("mailbox/Work", new Map([["evt-1", { url: "/a.ics" }]]));
    // Another server sharing the file files an entry of its own.
    const shared = JSON.parse(readFileSync(file(), "utf8"));
    shared["mailbox/Work"]["evt-9"] = { url: "/i.ics" };
    writeFileSync(file(), JSON.stringify(shared));

    setCachedObjects("mailbox/Work", new Map([["evt-2", { url: "/b.ics" }]]));
    expect(getCachedObject("mailbox/Work", "evt-9")).toEqual({ url: "/i.ics" });
  });

  it("starts over from a corrupt file instead of failing the listing", () => {
    setCachedObject("mailbox/Work", "evt-1", { url: "/a.ics" });
    writeFileSync(file(), '{"mailbox/Work":{"evt-1"');
    setCachedObjects("mailbox/Work", new Map([["evt-2", { url: "/b.ics" }]]));
    expect(getCachedObject("mailbox/Work", "evt-2")).toEqual({ url: "/b.ics" });
  });
});

describe("moveCachedCalendar", () => {
  it("rekeys every entry onto the new calendarId", () => {
    setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics", etag: "e1" });
    setCachedObject("mailbox/Work", "evt-2", { url: "/caldav/work/evt-2.ics" });

    moveCachedCalendar("mailbox/Work", "mailbox/Team");

    // The object URLs are untouched by a rename — only the key was stale.
    expect(getCachedObject("mailbox/Team", "evt-1")).toEqual({
      url: "/caldav/work/evt-1.ics",
      etag: "e1",
    });
    expect(getCachedObject("mailbox/Team", "evt-2")).toEqual({ url: "/caldav/work/evt-2.ics" });
    expect(getCachedObject("mailbox/Work", "evt-1")).toBeNull();
  });

  it("leaves other calendars alone", () => {
    setCachedObject("mailbox/Work", "evt-1", { url: "/a.ics" });
    setCachedObject("mailbox/Personal", "evt-2", { url: "/b.ics" });

    moveCachedCalendar("mailbox/Work", "mailbox/Team");

    expect(getCachedObject("mailbox/Personal", "evt-2")).toEqual({ url: "/b.ics" });
  });

  it("prefers entries already filed under the destination", () => {
    // A name reused after an earlier rename: the destination's own entries were
    // written against the URLs that name resolves to now, so they win.
    setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics" });
    setCachedObject("mailbox/Team", "evt-1", { url: "/caldav/team/evt-1.ics" });

    moveCachedCalendar("mailbox/Work", "mailbox/Team");

    expect(getCachedObject("mailbox/Team", "evt-1")).toEqual({ url: "/caldav/team/evt-1.ics" });
  });

  it("is a no-op when the ID did not change, or when there is nothing to move", () => {
    setCachedObject("mailbox/Work", "evt-1", { url: "/a.ics" });
    moveCachedCalendar("mailbox/Work", "mailbox/Work");
    expect(getCachedObject("mailbox/Work", "evt-1")).toEqual({ url: "/a.ics" });

    expect(() => moveCachedCalendar("mailbox/Ghost", "mailbox/Other")).not.toThrow();
    expect(getCachedObject("mailbox/Other", "evt-1")).toBeNull();
  });
});

describe("purgeCachedCalendar", () => {
  it("drops every entry for the calendar and nothing else", () => {
    setCachedObject("mailbox/Work", "evt-1", { url: "/a.ics" });
    setCachedObject("mailbox/Work", "evt-2", { url: "/b.ics" });
    setCachedObject("mailbox/Personal", "evt-3", { url: "/c.ics" });

    purgeCachedCalendar("mailbox/Work");

    expect(getCachedObject("mailbox/Work", "evt-1")).toBeNull();
    expect(getCachedObject("mailbox/Work", "evt-2")).toBeNull();
    expect(getCachedObject("mailbox/Personal", "evt-3")).toEqual({ url: "/c.ics" });
  });

  it("is a no-op for a calendar with no entries", () => {
    expect(() => purgeCachedCalendar("mailbox/Ghost")).not.toThrow();
  });
});
