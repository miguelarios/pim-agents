import { dispatchTool } from "@miguelarios/pim-core/mcp";
import type { ServerContext } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_TOOLS } from "../tools/emailTools.js";

/** A first-round context: no answers carried yet. */
const NOT_CONFIRMED = { mcpReq: { inputResponses: undefined } } as unknown as ServerContext;

/** A retry carrying "yes" for `key`. */
const confirmed = (key: string) =>
  ({
    mcpReq: { inputResponses: { [key]: { action: "accept", content: { confirm: true } } } },
  }) as unknown as ServerContext;

const SUMMARY = {
  uid: 3,
  messageId: "<n@test.com>",
  subject: "Weekly deals",
  from: { address: "news@shop.test" },
  to: [{ address: "me@test.com" }],
  date: "2026-12-01T09:00:00-06:00",
  flags: [],
  hasAttachments: false,
};

const imap = {
  matchEmails: vi.fn(),
  moveEmails: vi.fn(),
  markEmails: vi.fn(),
  archiveEmails: vi.fn(),
  getSpecialUseFolder: vi.fn(),
};

const call = (name: string, args: Record<string, unknown>, ctx = NOT_CONFIRMED) =>
  dispatchTool(EMAIL_TOOLS, name, args, { imap, smtp: {} } as any, ctx) as Promise<any>;

const body = (result: any) => JSON.parse(result.content[0].text);

/** n matching UIDs, 1..n. */
const matching = (n: number, sample: unknown[] = []) => ({
  uids: Array.from({ length: n }, (_, i) => i + 1),
  sample,
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.EMAIL_BULK_CONFIRM_ABOVE;
  imap.moveEmails.mockResolvedValue(undefined);
  imap.markEmails.mockResolvedValue(undefined);
  imap.archiveEmails.mockResolvedValue(undefined);
  imap.getSpecialUseFolder.mockImplementation(async (flag: string) => {
    if (flag === "\\Trash") return "Trash";
    if (flag === "\\Archive") return "Archive";
    throw new Error(`no ${flag}`);
  });
});

afterEach(() => {
  delete process.env.EMAIL_BULK_CONFIRM_ABOVE;
});

describe("selecting messages", () => {
  it.each(["move_email", "mark_email", "archive_email"])(
    "%s takes uids or query, not both and not neither",
    async (tool) => {
      const extra = { destination: "Later", flags: ["\\Seen"] };
      const both = await call(tool, { ...extra, uids: [1], query: { from: "a" } });
      const neither = await call(tool, extra);
      for (const result of [both, neither]) {
        expect(result.isError).toBe(true);
        expect(body(result).message).toMatch(/exactly one/);
      }
      expect(imap.matchEmails).not.toHaveBeenCalled();
    },
  );

  it("refuses an empty query rather than selecting the whole folder", async () => {
    for (const query of [
      {},
      { from: "  " },
      { tags: [] },
      { tags: [" "] },
      { subject: "-" },
      { hasAttachment: false },
    ]) {
      const result = await call("move_email", { query, destination: "Later" });
      expect(result.isError).toBe(true);
      expect(body(result).message).toMatch(/at least one filter/);
    }
    expect(imap.matchEmails).not.toHaveBeenCalled();
  });

  it("counts unread: false as a filter", async () => {
    imap.matchEmails.mockResolvedValue(matching(2));
    const result = await call("move_email", { query: { unread: false }, destination: "Later" });
    expect(body(result).status).toBe("moved");
  });

  it("refuses dryRun with uids", async () => {
    const result = await call("mark_email", { uids: [1], flags: ["\\Seen"], dryRun: true });
    expect(result.isError).toBe(true);
    expect(imap.markEmails).not.toHaveBeenCalled();
  });

  it("passes the query to the server as search filters, in the given folder", async () => {
    imap.matchEmails.mockResolvedValue(matching(2));
    await call("mark_email", {
      folder: "Lists",
      query: { from: "news@shop.test", before: "2026-11-01" },
      flags: ["\\Seen"],
    });
    expect(imap.matchEmails).toHaveBeenCalledWith(
      "Lists",
      { from: "news@shop.test", before: "2026-11-01" },
      0,
    );
    expect(imap.markEmails).toHaveBeenCalledWith("Lists", [1, 2], ["\\Seen"], "add");
  });
});

describe("dryRun", () => {
  it.each([
    ["move_email", { destination: "Later" }],
    ["mark_email", { flags: ["\\Seen"] }],
    ["archive_email", {}],
  ])("%s reports the count and a sample, and never writes", async (tool, extra) => {
    imap.matchEmails.mockResolvedValue(matching(120, [SUMMARY]));
    const result = await call(tool, { ...extra, query: { from: "shop.test" }, dryRun: true });

    expect(result.resultType).toBeUndefined();
    expect(result.structuredContent).toEqual({
      status: "dry_run",
      folder: "INBOX",
      matched: 120,
      sample: [SUMMARY],
      wouldConfirm: true,
    });
    expect(imap.matchEmails).toHaveBeenCalledWith("INBOX", { from: "shop.test" }, 10);
    expect(imap.moveEmails).not.toHaveBeenCalled();
    expect(imap.markEmails).not.toHaveBeenCalled();
    expect(imap.archiveEmails).not.toHaveBeenCalled();
  });

  it("says no confirmation is needed under the threshold", async () => {
    imap.matchEmails.mockResolvedValue(matching(3, [SUMMARY]));
    const result = await call("mark_email", {
      query: { from: "x" },
      flags: ["\\Seen"],
      dryRun: true,
    });
    expect(body(result).wouldConfirm).toBe(false);
  });

  it("says a Trash move will always confirm", async () => {
    imap.matchEmails.mockResolvedValue(matching(1, [SUMMARY]));
    const result = await call("move_email", {
      query: { from: "x" },
      destination: "Trash",
      dryRun: true,
    });
    expect(body(result).wouldConfirm).toBe(true);
    expect(imap.moveEmails).not.toHaveBeenCalled();
  });
});

describe("confirmation by count", () => {
  it("acts without asking at or under the threshold", async () => {
    imap.matchEmails.mockResolvedValue(matching(50));
    const result = await call("move_email", { query: { from: "x" }, destination: "Later" });
    expect(result.resultType).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ status: "moved", count: 50 });
    expect(imap.moveEmails).toHaveBeenCalledWith("INBOX", matching(50).uids, "Later");
  });

  it("asks above the threshold, naming the count, and writes nothing", async () => {
    imap.matchEmails.mockResolvedValue(matching(51));
    const result = await call("move_email", { query: { from: "x" }, destination: "Later" });
    expect(result.resultType).toBe("input_required");
    expect(result.inputRequests.confirm_bulk_move_email.params.message).toMatch(/51 emails/);
    expect(
      result.inputRequests.confirm_bulk_move_email.params.requestedSchema.properties.confirm.title,
    ).toBe("Move them?");
    expect(imap.moveEmails).not.toHaveBeenCalled();
  });

  it("acts once the user confirms", async () => {
    imap.matchEmails.mockResolvedValue(matching(51));
    const result = await call(
      "move_email",
      { query: { from: "x" }, destination: "Later" },
      confirmed("confirm_bulk_move_email"),
    );
    expect(result.structuredContent).toMatchObject({ status: "moved", count: 51 });
    expect(imap.moveEmails).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the user declines", async () => {
    imap.matchEmails.mockResolvedValue(matching(51));
    const declined = {
      mcpReq: { inputResponses: { confirm_bulk_mark_email: { action: "decline" } } },
    } as unknown as ServerContext;
    const result = await call("mark_email", { query: { from: "x" }, flags: ["\\Seen"] }, declined);
    expect(result.isError).toBe(true);
    expect(imap.markEmails).not.toHaveBeenCalled();
  });

  it("reads the threshold from EMAIL_BULK_CONFIRM_ABOVE", async () => {
    process.env.EMAIL_BULK_CONFIRM_ABOVE = "5";
    imap.matchEmails.mockResolvedValue(matching(6));
    const result = await call("archive_email", { query: { from: "x" } });
    expect(result.resultType).toBe("input_required");
    expect(result.inputRequests.confirm_archive_email.params.message).toMatch(/6 emails/);
  });

  it("confirms every matching query when the threshold is 0", async () => {
    process.env.EMAIL_BULK_CONFIRM_ABOVE = "0";
    imap.matchEmails.mockResolvedValue(matching(1));
    const result = await call("mark_email", { query: { from: "x" }, flags: ["\\Seen"] });
    expect(result.resultType).toBe("input_required");
    expect(result.inputRequests.confirm_bulk_mark_email.params.message).toMatch(/1 email /);
  });

  it("keeps the default when the threshold is not a whole number", async () => {
    process.env.EMAIL_BULK_CONFIRM_ABOVE = "lots";
    imap.matchEmails.mockResolvedValue(matching(50));
    const result = await call("mark_email", { query: { from: "x" }, flags: ["\\Seen"] });
    expect(result.resultType).toBeUndefined();
  });

  it("always asks before moving to Trash by query, however few match", async () => {
    imap.matchEmails.mockResolvedValue(matching(2));
    const result = await call("move_email", { query: { from: "x" }, destination: "Trash" });
    expect(result.resultType).toBe("input_required");
    expect(result.inputRequests.confirm_bulk_move_email.params.message).toMatch(
      /2 emails .* to Trash/,
    );
    expect(imap.moveEmails).not.toHaveBeenCalled();
  });

  it("does not ask for explicit uids, however many", async () => {
    const uids = matching(500).uids;
    const result = await call("move_email", { uids, destination: "Trash" });
    expect(result.resultType).toBeUndefined();
    expect(imap.moveEmails).toHaveBeenCalledWith("INBOX", uids, "Trash");
    expect(imap.matchEmails).not.toHaveBeenCalled();
  });

  it("writes nothing and asks nothing when a query matches nothing", async () => {
    process.env.EMAIL_BULK_CONFIRM_ABOVE = "0";
    imap.matchEmails.mockResolvedValue(matching(0));
    const result = await call("move_email", { query: { from: "x" }, destination: "Trash" });
    expect(result.structuredContent).toEqual({
      status: "moved",
      uids: [],
      count: 0,
      destination: "Trash",
    });
    expect(imap.moveEmails).not.toHaveBeenCalled();
  });

  it("reports a bad query value as invalid input", async () => {
    const { ValidationError } = await import("@miguelarios/pim-core");
    imap.matchEmails.mockRejectedValue(new ValidationError("since: not a date"));
    const result = await call("move_email", { query: { since: "soon" }, destination: "Later" });
    expect(result.isError).toBe(true);
    expect(imap.moveEmails).not.toHaveBeenCalled();
  });
});

describe("move_email by query", () => {
  it("refuses a destination that is the source folder", async () => {
    const result = await call("move_email", { query: { from: "x" }, destination: "INBOX" });
    expect(result.isError).toBe(true);
    expect(imap.matchEmails).not.toHaveBeenCalled();
  });
});

describe("archive_email", () => {
  it("marks read and moves to the \\Archive folder", async () => {
    const result = await call("archive_email", { uids: [4, 5] });
    expect(imap.getSpecialUseFolder).toHaveBeenCalledWith("\\Archive");
    expect(imap.archiveEmails).toHaveBeenCalledWith("INBOX", [4, 5], "Archive");
    expect(result.structuredContent).toEqual({
      status: "archived",
      uids: [4, 5],
      count: 2,
      destination: "Archive",
    });
  });

  it("archives by query", async () => {
    imap.matchEmails.mockResolvedValue(matching(3));
    const result = await call("archive_email", { query: { from: "shop.test" } });
    expect(imap.archiveEmails).toHaveBeenCalledWith("INBOX", [1, 2, 3], "Archive");
    expect(body(result).count).toBe(3);
  });

  it("fails clearly when the account has no \\Archive folder", async () => {
    const { EmailError, ErrorCode } = await import("@miguelarios/pim-core");
    imap.getSpecialUseFolder.mockRejectedValue(
      new EmailError("FOLDER_NOT_FOUND: No folder found for \\Archive", ErrorCode.FOLDER_NOT_FOUND),
    );
    const result = await call("archive_email", { uids: [1] });
    expect(result.isError).toBe(true);
    expect(body(result).message).toMatch(/Archive/);
    expect(imap.archiveEmails).not.toHaveBeenCalled();
  });

  it("refuses to archive from the archive folder itself", async () => {
    const result = await call("archive_email", { folder: "Archive", uids: [1] });
    expect(result.isError).toBe(true);
    expect(imap.archiveEmails).not.toHaveBeenCalled();
  });
});
