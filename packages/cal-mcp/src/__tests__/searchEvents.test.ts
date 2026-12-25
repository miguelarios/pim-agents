/**
 * search_events reads events as stored and has only the matching ones expanded
 * (#234). Runs the real tool, service and ICS parser; only tsdav is mocked.
 */
import { dispatchTool } from "@miguelarios/pim-core/mcp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  login: vi.fn(),
  fetchCalendars: vi.fn(),
  calendarQuery: vi.fn(),
  fetchCalendarObjects: vi.fn(),
}));
vi.mock("tsdav", () => ({ DAVClient: vi.fn(() => client) }));

import { CalDavService } from "../services/CalDavService.js";
import { CALENDAR_TOOLS } from "../tools/calendarTools.js";

const BASE = "https://dav.example/caldav/work/";

function ics(uid: string, ...lines: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTART:20261116T150000Z",
    "DTEND:20261116T160000Z",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

/** A server holding `stored`, by file name; answers in reverse order for a multiget. */
function serve(stored: Record<string, string>) {
  client.calendarQuery.mockResolvedValue(
    Object.entries(stored).map(([name, data]) => ({
      href: `/caldav/work/${name}.ics`,
      props: { getetag: "e", calendarData: data },
    })),
  );
  client.fetchCalendarObjects.mockImplementation(async ({ objectUrls }) => {
    const all = Object.entries(stored).map(([name, data]) => ({
      url: `${BASE}${name}.ics`,
      etag: "e",
      data,
    }));
    return objectUrls ? all.filter((o) => objectUrls.includes(o.url)).reverse() : all;
  });
}

async function search(query: string, detailLevel?: "full") {
  const service = new CalDavService({
    accounts: [{ id: "mb", url: "https://dav.example/caldav/", username: "u", password: "p" }],
  });
  const range = { start: "2026-11-16", end: "2026-11-17" };
  const args = { query, calendar: "mb/Work", detailLevel, ...range };
  const result = await dispatchTool(CALENDAR_TOOLS, "search_events", args, service);
  const content = result as { structuredContent?: { events: { uid: string }[] } };
  return content.structuredContent?.events.map((e) => e.uid);
}

const listings = () =>
  client.fetchCalendarObjects.mock.calls.filter(([params]) => !params.objectUrls);

describe("search_events expands only what matches", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    client.fetchCalendars.mockResolvedValue([
      { displayName: "Work", url: BASE, ctag: "1", components: ["VEVENT"] },
    ]);
  });

  it("expands nothing when no event mentions the text", async () => {
    serve({ a: ics("a", "SUMMARY:Standup", "DESCRIPTION:About the dentist") });

    expect(await search("dentist")).toEqual([]);
    expect(client.calendarQuery).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(client.calendarQuery.mock.calls[0])).not.toContain("expand");
    expect(client.fetchCalendarObjects).not.toHaveBeenCalled();
  });

  it("asks the server to expand only the matches, and keeps its order", async () => {
    serve({
      a: ics("a", "SUMMARY:Dentist"),
      b: ics("b", "SUMMARY:Standup"),
      c: ics("c", "LOCATION:DENTIST Street 5"),
    });

    expect(await search("dentist")).toEqual(["a", "c"]);
    expect(client.fetchCalendarObjects).toHaveBeenCalledTimes(1);
    expect(client.fetchCalendarObjects.mock.calls[0][0]).toMatchObject({
      objectUrls: [`${BASE}a.ics`, `${BASE}c.ics`],
      timeRange: { start: expect.any(String), end: expect.any(String) },
      expand: true,
    });
  });

  it.each([
    ["a folded line", "SUMMARY:Den\r\n tist", "dentist"],
    ["a parameter", "SUMMARY;LANGUAGE=en:Dentist", "dentist"],
    ["escaped characters", "SUMMARY:Smith\\, Jones\\; a\\\\b", "smith, jones; a\\b"],
    ["a line break", "LOCATION:Main St\\nDallas", "st\ndallas"],
    ["a sigma at the start", "SUMMARY:Σ. Παπαδόπουλος", "Σ. Παπ"],
    ["accents", "SUMMARY:CAFÉ", "café"],
    ["a line separator", "SUMMARY:One\u2028dentist", "dentist"],
  ])("finds text with %s", async (_, line, query) => {
    serve({ a: ics("a", line) });
    expect(await search(query)).toEqual(["a"]);
  });

  it("looks in descriptions with detailLevel=full", async () => {
    serve({ a: ics("a", "SUMMARY:Standup", "DESCRIPTION:About the dentist") });
    expect(await search("dentist", "full")).toEqual(["a"]);
  });

  it("lists the range when many events match, or when naming them fails", async () => {
    const many = Array.from({ length: 101 }, (_, i) => [`e${i}`, ics(`e${i}`, "SUMMARY:Dentist")]);
    serve(Object.fromEntries(many));
    expect(await search("dentist")).toHaveLength(101);
    expect(listings()).toHaveLength(1);

    vi.clearAllMocks();
    serve({ a: ics("a", "SUMMARY:Dentist") });
    client.fetchCalendarObjects.mockRejectedValueOnce(new Error("incomplete response"));
    expect(await search("dentist")).toEqual(["a"]);
    expect(listings()).toHaveLength(1);
  });

  it("returns every event for an empty query, also one without a title", async () => {
    serve({ a: ics("a"), b: ics("b", "SUMMARY:Standup") });
    expect(await search("")).toEqual(["a", "b"]);
  });

  it("lists the range when the server leaves out an event's data", async () => {
    serve({ a: ics("a", "SUMMARY:Dentist") });
    client.calendarQuery.mockResolvedValue([{ href: "/caldav/work/a.ics", props: {} }]);
    expect(await search("dentist")).toEqual(["a"]);
  });
});
