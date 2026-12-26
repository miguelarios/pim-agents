import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ImapService } from "../services/ImapService.js";

// Mock imapflow
const mockFetchOne = vi.fn();
const mockFetch = vi.fn();
const mockSearch = vi.fn();
const mockMessageMove = vi.fn();
const mockMessageCopy = vi.fn();
const mockMessageDelete = vi.fn();
const mockMessageFlagsAdd = vi.fn();
const mockMessageFlagsRemove = vi.fn();
const mockList = vi.fn();
const mockMailboxCreate = vi.fn();
const mockMailboxDelete = vi.fn();
const mockMailboxRename = vi.fn();
const mockDownload = vi.fn();
const mockStatus = vi.fn();
const mockGetMailboxLock = vi.fn();
const mockAppend = vi.fn();
const mockExec = vi.fn();
/** The selected mailbox every client reports; a test can set its path or flags. */
const mockMailbox: {
  exists: number;
  flags: Set<string>;
  path?: string;
  permanentFlags?: Set<string>;
} = { exists: 100, flags: new Set() };
/** Shared across the per-call client objects, so a test can turn SORT on. */
const mockCapabilities = new Map<string, boolean | number>();
const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockLogout = vi.fn().mockResolvedValue(undefined);

vi.mock("imapflow", () => ({
  ImapFlow: vi.fn().mockImplementation(() => ({
    on: vi.fn(),
    connect: mockConnect,
    logout: mockLogout,
    close: vi.fn(),
    usable: true,
    mailboxOpen: vi.fn().mockResolvedValue({ path: "INBOX" }),
    getMailboxLock: mockGetMailboxLock.mockResolvedValue({
      release: vi.fn(),
    }),
    // A server states a message's size when asked, which these fixtures leave out.
    fetchOne: async (range: string, query: any, options: any) => {
      const reply = await mockFetchOne(range, query, options);
      return reply?.source && query.size ? { size: reply.source.length, ...reply } : reply;
    },
    fetch: mockFetch,
    search: mockSearch,
    messageMove: mockMessageMove,
    messageCopy: mockMessageCopy,
    messageDelete: mockMessageDelete,
    messageFlagsAdd: mockMessageFlagsAdd,
    messageFlagsRemove: mockMessageFlagsRemove,
    list: mockList,
    mailboxCreate: mockMailboxCreate,
    mailboxDelete: mockMailboxDelete,
    mailboxRename: mockMailboxRename,
    download: mockDownload,
    status: mockStatus,
    append: mockAppend,
    exec: mockExec,
    capabilities: mockCapabilities,
    enabled: new Set(),
    mailbox: mockMailbox,
  })),
}));

// Mock mailparser
vi.mock("mailparser", () => ({
  simpleParser: vi.fn().mockResolvedValue({
    messageId: "<msg-1@test.com>",
    subject: "Test Subject",
    from: { value: [{ address: "sender@test.com", name: "Sender" }] },
    to: { value: [{ address: "recipient@test.com", name: "Recipient" }] },
    cc: null,
    date: new Date("2026-03-04T12:00:00Z"),
    text: "Hello world",
    html: "<p>Hello world</p>",
    attachments: [
      {
        filename: "doc.pdf",
        contentType: "application/pdf",
        size: 1024,
        content: Buffer.from("pdf-content"),
      },
    ],
  }),
}));

const testConfig = {
  imap: {
    host: "imap.test.com",
    port: 993,
    user: "user@test.com",
    pass: "secret",
    secure: true,
  },
  smtp: {
    host: "smtp.test.com",
    port: 465,
    user: "user@test.com",
    pass: "secret",
    secure: true,
  },
};

describe("ImapService", () => {
  let service: ImapService;

  beforeEach(() => {
    vi.clearAllMocks();
    // imapflow resolves these to a result on success and `false` on a refusal.
    mockMessageMove.mockResolvedValue({ path: "INBOX", destination: "Archive" });
    mockMessageFlagsAdd.mockResolvedValue(true);
    mockMessageFlagsRemove.mockResolvedValue(true);
    mockStatus.mockResolvedValue({ path: "INBOX", messages: 0 });
    mockCapabilities.clear();
    mockCapabilities.set("MOVE", true);
    service = new ImapService(testConfig);
  });

  describe("IMAP_POOL_SIZE", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("0 logs every call in and out, as before the pool", async () => {
      vi.stubEnv("IMAP_POOL_SIZE", "0");
      const unpooled = new ImapService(testConfig);
      mockList.mockResolvedValue([]);
      await unpooled.listFolders();
      await unpooled.listFolders();
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockLogout).toHaveBeenCalledTimes(2);
    });

    it("leaves writes on a connection of their own, logged out afterwards", async () => {
      mockList.mockResolvedValue([]);
      mockMessageFlagsAdd.mockResolvedValue(true);
      await service.listFolders();
      expect(mockLogout).not.toHaveBeenCalled();
      await service.markEmails("INBOX", [1], ["\\Seen"], "add");
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockLogout).toHaveBeenCalledTimes(1);
      await service.listFolders();
      expect(mockConnect).toHaveBeenCalledTimes(2);
    });

    it("falls back to the default when it cannot be read", async () => {
      vi.stubEnv("IMAP_POOL_SIZE", "lots");
      mockList.mockResolvedValue([]);
      await new ImapService(testConfig).listFolders();
      expect(mockLogout).not.toHaveBeenCalled();
    });
  });

  describe("listFolders", () => {
    it("returns list of IMAP folders", async () => {
      mockList.mockResolvedValueOnce([
        {
          path: "INBOX",
          specialUse: "\\Inbox",
          delimiter: "/",
          listed: true,
          subscribed: true,
        },
        {
          path: "Sent",
          specialUse: "\\Sent",
          delimiter: "/",
          listed: true,
          subscribed: true,
        },
        {
          path: "Trash",
          specialUse: "\\Trash",
          delimiter: "/",
          listed: true,
          subscribed: true,
        },
      ]);

      const folders = await service.listFolders();
      expect(folders).toHaveLength(3);
      expect(folders[0]).toEqual({
        path: "INBOX",
        specialUse: "\\Inbox",
        delimiter: "/",
      });
      expect(mockConnect).toHaveBeenCalled();
      // Kept for the next call rather than logged out.
      expect(mockLogout).not.toHaveBeenCalled();
    });
  });

  describe("searchEmails", () => {
    it("skips another client's flag change arriving among the results", async () => {
      mockSearch.mockResolvedValueOnce([101]);
      mockFetch.mockReturnValueOnce(
        (async function* () {
          // As imapflow passes on `* 7 FETCH (FLAGS (\\Seen))`: no UID.
          yield { seq: 7, flags: new Set(["\\Seen"]) };
          yield { uid: 101, envelope: { subject: "First" }, flags: new Set() };
        })(),
      );

      const results = await service.searchEmails("INBOX");
      expect(results.map((r) => r.uid)).toEqual([101]);
    });

    it("searches emails and returns summaries", async () => {
      mockSearch.mockResolvedValueOnce([101, 102]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-101@test.com>",
            subject: "First",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-04"),
          },
          flags: new Set(["\\Seen"]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "Second",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "d@test.com", name: "D" }],
            date: new Date("2026-03-03"),
          },
          flags: new Set([]),
          bodyStructure: {
            childNodes: [{ type: "multipart/mixed" }],
          },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails("INBOX", {}, { limit: 10 });
      expect(results).toHaveLength(2);
      expect(results[0].uid).toBe(101);
      expect(results[0].subject).toBe("First");
      expect(results[0].flags).toContain("\\Seen");
      expect(results[1].uid).toBe(102);
      expect(results[1].subject).toBe("Second");
    });

    it("returns results sorted by date descending", async () => {
      mockSearch.mockResolvedValueOnce([101, 102, 103]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-101@test.com>",
            subject: "Old",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-01"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "Newest",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "d@test.com", name: "D" }],
            date: new Date("2026-03-10"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 103,
          envelope: {
            messageId: "<msg-103@test.com>",
            subject: "Middle",
            from: [{ address: "e@test.com", name: "E" }],
            to: [{ address: "f@test.com", name: "F" }],
            date: new Date("2026-03-05"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails("INBOX", {}, { limit: 10 });
      expect(results[0].subject).toBe("Newest");
      expect(results[1].subject).toBe("Middle");
      expect(results[2].subject).toBe("Old");
    });

    it("passes search criteria from SearchParams to IMAP", async () => {
      mockSearch.mockResolvedValueOnce([]);

      await service.searchEmails("INBOX", { from: "boss@work.com", unread: true });
      expect(mockSearch).toHaveBeenCalledWith(
        { from: "boss@work.com", seen: false },
        { uid: true },
      );
    });

    it("searches the local day in TZ, shaped for the server's capabilities", async () => {
      vi.stubEnv("TZ", "Europe/Berlin");
      const local = new ImapService(testConfig);
      try {
        // No WITHIN: UTC midnight of the local dates, so imapflow sends
        // SINCE 16-Nov-2026 (local midnight here is 23:00Z on the 15th).
        mockSearch.mockResolvedValueOnce([]);
        await local.searchEmails("INBOX", { since: "2026-11-16", before: "2026-11-17" });
        expect(mockSearch).toHaveBeenLastCalledWith(
          { since: new Date("2026-11-16T00:00:00Z"), before: new Date("2026-11-17T00:00:00Z") },
          { uid: true },
        );

        // WITHIN: the exact local midnights, which imapflow turns into seconds.
        mockCapabilities.set("WITHIN", true);
        mockSearch.mockResolvedValueOnce([]);
        await local.searchEmails("INBOX", { since: "2026-11-16", before: "2026-11-17" });
        expect(mockSearch).toHaveBeenLastCalledWith(
          { since: new Date("2026-11-15T23:00:00Z"), before: new Date("2026-11-16T23:00:00Z") },
          { uid: true },
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("intersects UIDs when criteria has duplicate keys (multi-word subject)", async () => {
      // First search: subject "dinner" → UIDs [101, 102, 103]
      mockSearch.mockResolvedValueOnce([101, 102, 103]);
      // Second search: subject "movie" → UIDs [102, 103, 104]
      mockSearch.mockResolvedValueOnce([102, 103, 104]);

      const messages = [
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "Dinner and a movie",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-04"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 103,
          envelope: {
            messageId: "<msg-103@test.com>",
            subject: "Movie dinner plans",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "d@test.com", name: "D" }],
            date: new Date("2026-03-03"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails("INBOX", { subject: "dinner movie" });

      // Should have called search twice — once per token
      expect(mockSearch).toHaveBeenCalledTimes(2);
      expect(mockSearch).toHaveBeenCalledWith({ subject: "dinner" }, { uid: true });
      expect(mockSearch).toHaveBeenCalledWith({ subject: "movie" }, { uid: true });

      // Should return only the intersection: UIDs 102 and 103
      expect(results).toHaveLength(2);
      expect(results.map((r) => r.uid).sort()).toEqual([102, 103]);
    });

    it("sorts by date ascending when sortOrder is asc", async () => {
      mockSearch.mockResolvedValueOnce([101, 102, 103]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-101@test.com>",
            subject: "Old",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-01"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "Newest",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "d@test.com", name: "D" }],
            date: new Date("2026-03-10"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 103,
          envelope: {
            messageId: "<msg-103@test.com>",
            subject: "Middle",
            from: [{ address: "e@test.com", name: "E" }],
            to: [{ address: "f@test.com", name: "F" }],
            date: new Date("2026-03-05"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails(
        "INBOX",
        {},
        { limit: 10, sortBy: "date", sortOrder: "asc" },
      );
      expect(results[0].subject).toBe("Old");
      expect(results[1].subject).toBe("Middle");
      expect(results[2].subject).toBe("Newest");
    });

    it("sorts by from name (case-insensitive)", async () => {
      mockSearch.mockResolvedValueOnce([101, 102, 103]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-101@test.com>",
            subject: "S1",
            from: [{ address: "charlie@test.com", name: "Charlie" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-01"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "S2",
            from: [{ address: "alice@test.com", name: "alice" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-02"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 103,
          envelope: {
            messageId: "<msg-103@test.com>",
            subject: "S3",
            from: [{ address: "bob@test.com", name: "Bob" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-03"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails(
        "INBOX",
        {},
        { limit: 10, sortBy: "from", sortOrder: "asc" },
      );
      expect(results[0].from.name).toBe("alice");
      expect(results[1].from.name).toBe("Bob");
      expect(results[2].from.name).toBe("Charlie");
    });

    it("sorts by from address when name is undefined", async () => {
      mockSearch.mockResolvedValueOnce([101, 102]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-101@test.com>",
            subject: "S1",
            from: [{ address: "zoe@test.com", name: undefined }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-01"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "S2",
            from: [{ address: "alice@test.com", name: "Alice" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-02"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails(
        "INBOX",
        {},
        { limit: 10, sortBy: "from", sortOrder: "asc" },
      );
      expect(results[0].from.name).toBe("Alice");
      expect(results[1].from.address).toBe("zoe@test.com");
    });

    it("sorts by subject (case-insensitive)", async () => {
      mockSearch.mockResolvedValueOnce([101, 102, 103]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-101@test.com>",
            subject: "Zulu",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-01"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "alpha",
            from: [{ address: "b@test.com", name: "B" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-02"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 103,
          envelope: {
            messageId: "<msg-103@test.com>",
            subject: "Bravo",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "x@test.com", name: "X" }],
            date: new Date("2026-03-03"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails(
        "INBOX",
        {},
        { limit: 10, sortBy: "subject", sortOrder: "asc" },
      );
      expect(results[0].subject).toBe("alpha");
      expect(results[1].subject).toBe("Bravo");
      expect(results[2].subject).toBe("Zulu");
    });

    it("Tier 2: sorts within page when >1000 UIDs with non-date sortBy", async () => {
      const allUids = Array.from({ length: 1500 }, (_, i) => i + 1);
      mockSearch.mockResolvedValueOnce(allUids);

      // After reversing and slicing offset=0 limit=2: [1500, 1499]
      const fetchedMessages = [
        {
          uid: 1500,
          envelope: {
            messageId: "<msg-1500@test.com>",
            subject: "Zulu",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-05"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 1499,
          envelope: {
            messageId: "<msg-1499@test.com>",
            subject: "Alpha",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "d@test.com", name: "D" }],
            date: new Date("2026-03-10"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of fetchedMessages) yield msg;
        })(),
      );

      const results = await service.searchEmails(
        "INBOX",
        {},
        { limit: 2, offset: 0, sortBy: "subject", sortOrder: "asc" },
      );
      expect(results).toHaveLength(2);
      expect(results[0].subject).toBe("Alpha");
      expect(results[1].subject).toBe("Zulu");
    });

    it("Tier 2: fetches only the paginated slice when >1000 UIDs are returned", async () => {
      // Generate 1500 ascending UIDs: [1, 2, ..., 1500]
      const allUids = Array.from({ length: 1500 }, (_, i) => i + 1);
      mockSearch.mockResolvedValueOnce(allUids);

      // After reversing: [1500, 1499, ..., 1]
      // With offset=0, limit=2 the slice is [1500, 1499]
      // fetchSummaries is called with those two UIDs
      const fetchedMessages = [
        {
          uid: 1500,
          envelope: {
            messageId: "<msg-1500@test.com>",
            subject: "Older",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-05"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
        {
          uid: 1499,
          envelope: {
            messageId: "<msg-1499@test.com>",
            subject: "Newest",
            from: [{ address: "c@test.com", name: "C" }],
            to: [{ address: "d@test.com", name: "D" }],
            date: new Date("2026-03-10"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of fetchedMessages) yield msg;
        })(),
      );

      const results = await service.searchEmails("INBOX", {}, { limit: 2, offset: 0 });

      // Only 2 messages fetched, not all 1500
      expect(results).toHaveLength(2);

      // fetch was called with only the sliced UIDs, not all 1500
      expect(mockFetch).toHaveBeenCalledWith(
        "1500,1499",
        expect.objectContaining({ envelope: true, uid: true }),
        { uid: true },
      );

      // Results sorted by date descending
      expect(results[0].subject).toBe("Newest");
      expect(results[1].subject).toBe("Older");
    });

    it("folds base criteria into each IMAP SEARCH call for tokenized fields", async () => {
      // First search: from + subject "dinner" → UIDs [101, 102]
      mockSearch.mockResolvedValueOnce([101, 102]);
      // Second search: from + subject "movie" → UIDs [102, 103]
      mockSearch.mockResolvedValueOnce([102, 103]);

      const messages = [
        {
          uid: 102,
          envelope: {
            messageId: "<msg-102@test.com>",
            subject: "Dinner and a movie",
            from: [{ address: "alice@test.com", name: "Alice" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-04"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails("INBOX", {
        from: "alice@test.com",
        subject: "dinner movie",
      });

      // Should have called search twice — each with from folded in
      expect(mockSearch).toHaveBeenCalledTimes(2);
      expect(mockSearch).toHaveBeenCalledWith(
        { from: "alice@test.com", subject: "dinner" },
        { uid: true },
      );
      expect(mockSearch).toHaveBeenCalledWith(
        { from: "alice@test.com", subject: "movie" },
        { uid: true },
      );

      // Intersection: only UID 102
      expect(results).toHaveLength(1);
      expect(results[0].uid).toBe(102);
    });
  });

  describe("fetchEmail", () => {
    it("fetches a full email by UID", async () => {
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw email source"),
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "application/pdf",
              part: "2",
              size: 1024,
              disposition: "attachment",
              dispositionParameters: { filename: "doc.pdf" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 12345);
      expect(email.subject).toBe("Test Subject");
      expect(email.textBody).toBe("Hello world");
      expect(email.attachments).toHaveLength(1);
      expect(email.attachments[0].filename).toBe("doc.pdf");
    });

    it("returns inReplyTo and references from parsed email", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce({
        messageId: "<msg-1@test.com>",
        subject: "Re: Original",
        from: { value: [{ address: "sender@test.com", name: "Sender" }] },
        to: { value: [{ address: "recipient@test.com", name: "Recipient" }] },
        cc: null,
        date: new Date("2026-03-04T12:00:00Z"),
        text: "Reply body",
        html: null,
        attachments: [],
        inReplyTo: "<original@test.com>",
        references: ["<root@test.com>", "<original@test.com>"],
      } as any);

      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw email"),
        uid: 42,
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.inReplyTo).toBe("<original@test.com>");
      expect(email.references).toEqual(["<root@test.com>", "<original@test.com>"]);
    });

    it("surfaces Reply-To and Bcc so a reply-all can use them", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce({
        messageId: "<msg-1@test.com>",
        subject: "Budget",
        from: { value: [{ address: "ada@example.com", name: "Ada" }] },
        replyTo: { value: [{ address: "list@example.com", name: "List" }] },
        to: { value: [{ address: "me@test.com" }] },
        cc: { value: [{ address: "cara@example.com" }] },
        bcc: { value: [{ address: "dan@example.com" }] },
        date: new Date("2026-03-04T12:00:00Z"),
        text: "body",
        attachments: [],
      } as any);
      mockFetchOne.mockResolvedValueOnce({ source: Buffer.from("raw email"), uid: 42 });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.replyTo).toEqual([{ name: "List", address: "list@example.com" }]);
      expect(email.bcc).toEqual([{ name: undefined, address: "dan@example.com" }]);
      expect(email.cc).toEqual([{ name: undefined, address: "cara@example.com" }]);
    });

    it("omits Reply-To and Bcc entirely when the message carries neither", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce({
        messageId: "<msg-1@test.com>",
        subject: "Budget",
        from: { value: [{ address: "ada@example.com" }] },
        to: { value: [{ address: "me@test.com" }] },
        cc: null,
        date: new Date("2026-03-04T12:00:00Z"),
        text: "body",
        attachments: [],
      } as any);
      mockFetchOne.mockResolvedValueOnce({ source: Buffer.from("raw email"), uid: 42 });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email).not.toHaveProperty("replyTo");
      expect(email).not.toHaveProperty("bcc");
    });

    it("returns null inReplyTo and empty references for non-reply emails", async () => {
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw email"),
        uid: 10,
      });

      const email = await service.fetchEmail("INBOX", 10);
      expect(email.inReplyTo).toBeNull();
      expect(email.references).toEqual([]);
    });
  });

  describe("fetchEmail attachment part IDs", () => {
    it("reports bodystructure part paths, not array indices", async () => {
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        flags: new Set(["\\Seen", "\\Flagged"]),
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            {
              type: "multipart/alternative",
              part: "1",
              childNodes: [
                { type: "text/plain", part: "1.1", size: 20 },
                { type: "text/html", part: "1.2", size: 40 },
              ],
            },
            {
              type: "application/pdf",
              part: "2",
              size: 1024,
              disposition: "attachment",
              dispositionParameters: { filename: "doc.pdf" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.attachments).toEqual([
        { filename: "doc.pdf", contentType: "application/pdf", size: 1024, partId: "2" },
      ]);
      expect(email.flags).toEqual(expect.arrayContaining(["\\Seen", "\\Flagged"]));
      expect(email.hasAttachments).toBe(true);
    });
  });

  describe("fetchEmail inline-disposition attachments", () => {
    /**
     * Apple Mail (iOS and macOS) writes forwarded file attachments as
     * `Content-Disposition: inline`, nested in a multipart/mixed under a
     * multipart/alternative. Content-ID is the discriminator: a file
     * attachment has none, an image referenced by the HTML body does.
     */
    function forwarded(pdfPart: Record<string, unknown>) {
      return {
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "multipart/mixed",
              part: "2",
              childNodes: [{ type: "text/html", part: "2.1", size: 40 }, pdfPart],
            },
          ],
        },
      };
    }

    it("collects an inline attachment with a filename and no Content-ID", async () => {
      mockFetchOne.mockResolvedValueOnce(
        forwarded({
          type: "application/pdf",
          part: "2.2",
          size: 2048,
          disposition: "inline",
          dispositionParameters: { filename: "scan.pdf" },
          parameters: { name: "scan.pdf" },
        }),
      );

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.hasAttachments).toBe(true);
      expect(email.attachments).toEqual([
        { filename: "scan.pdf", contentType: "application/pdf", size: 2048, partId: "2.2" },
      ]);
    });

    it("skips an inline image that the HTML body references by Content-ID", async () => {
      mockFetchOne.mockResolvedValueOnce(
        forwarded({
          type: "image/png",
          part: "2.2",
          size: 512,
          id: "<logo@signature>",
          disposition: "inline",
          dispositionParameters: { filename: "logo.png" },
          parameters: { name: "logo.png" },
        }),
      );

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.hasAttachments).toBe(false);
      expect(email.attachments).toEqual([]);
    });

    it("still collects a part explicitly marked as an attachment", async () => {
      mockFetchOne.mockResolvedValueOnce(
        forwarded({
          type: "application/pdf",
          part: "2.2",
          size: 2048,
          disposition: "attachment",
          dispositionParameters: { filename: "doc.pdf" },
        }),
      );

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.attachments).toHaveLength(1);
      expect(email.attachments[0].partId).toBe("2.2");
    });

    it("still collects an inline text/calendar part carrying a Content-ID", async () => {
      mockFetchOne.mockResolvedValueOnce(
        forwarded({
          type: "text/calendar",
          part: "2.2",
          size: 64,
          id: "<invite@test.com>",
          disposition: "inline",
          parameters: { method: "REQUEST", charset: "utf-8" },
        }),
      );

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.attachments).toHaveLength(1);
      expect(email.attachments[0].contentType).toBe("text/calendar");
    });

    it("skips an inline part with no filename and no Content-ID", async () => {
      mockFetchOne.mockResolvedValueOnce(
        forwarded({ type: "image/png", part: "2.2", size: 512, disposition: "inline" }),
      );

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.attachments).toEqual([]);
    });
  });

  describe("fetchEmail calendar parts", () => {
    const ICS = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:invite-1@test.com",
      "DTSTART:20260815T140000Z",
      "SUMMARY:Planning sync",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    /** Parsed-message shape with a decoded inline calendar part and no filename. */
    function parsedWithCalendar(attachments: unknown[]) {
      return {
        messageId: "<invite@test.com>",
        subject: "Invitation",
        from: { value: [{ address: "organizer@test.com", name: "Organizer" }] },
        to: { value: [{ address: "attendee@test.com", name: "Attendee" }] },
        cc: null,
        date: new Date("2026-08-10T12:00:00Z"),
        text: "You are invited.",
        html: null,
        attachments,
      } as any;
    }

    it("surfaces an inline base64 text/calendar part with no filename or disposition", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: ICS.length,
            content: Buffer.from(ICS, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "text/calendar",
              part: "2",
              size: 228,
              encoding: "base64",
              parameters: { charset: "utf-8", method: "REQUEST" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.hasAttachments).toBe(true);
      expect(email.attachments).toEqual([
        expect.objectContaining({ contentType: "text/calendar", partId: "2" }),
      ]);
      expect(email.calendarParts).toEqual([
        {
          partId: "2",
          contentType: "text/calendar",
          method: "REQUEST",
          filename: null,
          size: 228,
          content: expect.stringContaining("BEGIN:VCALENDAR"),
        },
      ]);
    });

    it("surfaces a quoted-printable inline calendar part", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: ICS.length,
            content: Buffer.from(ICS, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "text/calendar",
              part: "2",
              size: 180,
              encoding: "quoted-printable",
              parameters: { charset: "utf-8", method: "REQUEST" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.hasAttachments).toBe(true);
      expect(email.calendarParts?.[0].content).toContain("BEGIN:VCALENDAR");
      expect(email.calendarParts?.[0].method).toBe("REQUEST");
    });

    it("lists a calendar part that is a proper attachment exactly once per array", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: "invite.ics",
            size: ICS.length,
            content: Buffer.from(ICS, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "text/calendar",
              part: "2",
              size: 228,
              disposition: "attachment",
              dispositionParameters: { filename: "invite.ics" },
              parameters: { method: "REQUEST" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);

      expect(email.attachments).toEqual([
        { filename: "invite.ics", contentType: "text/calendar", size: 228, partId: "2" },
      ]);
      expect(email.calendarParts).toHaveLength(1);
      expect(email.calendarParts?.[0].filename).toBe("invite.ics");
    });

    it("handles a non-multipart message whose entire body is text/calendar", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: ICS.length,
            content: Buffer.from(ICS, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "text/calendar",
          size: 228,
          encoding: "base64",
          parameters: { charset: "utf-8", method: "REQUEST" },
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.hasAttachments).toBe(true);
      expect(email.calendarParts?.[0].partId).toBe("1");
      expect(email.calendarParts?.[0].content).toContain("BEGIN:VCALENDAR");
    });

    it("omits content and sets truncated for oversized calendar parts", async () => {
      const bigIcs = `BEGIN:VCALENDAR\r\nDESCRIPTION:${"x".repeat(300 * 1024)}\r\nEND:VCALENDAR`;
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: bigIcs.length,
            content: Buffer.from(bigIcs, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "text/calendar",
              part: "2",
              size: 410_000,
              encoding: "base64",
              parameters: { method: "REQUEST" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.calendarParts?.[0].content).toBeUndefined();
      expect(email.calendarParts?.[0].truncated).toBe(true);
      expect(email.calendarParts?.[0].partId).toBe("2");
      expect(email.calendarParts?.[0].method).toBe("REQUEST");
    });

    it("falls back to metadata-only entries when decoded parts cannot be correlated", async () => {
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: ICS.length,
            content: Buffer.from(ICS, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            {
              type: "text/calendar",
              part: "1",
              size: 228,
              encoding: "base64",
              parameters: { method: "REQUEST" },
            },
            {
              type: "text/calendar",
              part: "2",
              size: 190,
              encoding: "base64",
              parameters: { method: "REPLY" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.calendarParts).toHaveLength(2);
      for (const part of email.calendarParts ?? []) {
        expect(part.content).toBeUndefined();
      }
    });

    it("pairs decoded content with the right part when several calendar parts exist", async () => {
      const replyIcs = ICS.replace("METHOD:REQUEST", "METHOD:REPLY");
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: ICS.length,
            content: Buffer.from(ICS, "utf-8"),
          },
          {
            contentType: "text/calendar",
            filename: undefined,
            size: replyIcs.length,
            content: Buffer.from(replyIcs, "utf-8"),
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            {
              type: "text/calendar",
              part: "1",
              size: 228,
              encoding: "base64",
              parameters: { method: "REQUEST" },
            },
            {
              type: "text/calendar",
              part: "2",
              size: 226,
              encoding: "base64",
              parameters: { method: "REPLY" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.calendarParts).toHaveLength(2);
      expect(email.calendarParts?.[0].method).toBe("REQUEST");
      expect(email.calendarParts?.[0].content).toContain("METHOD:REQUEST");
      expect(email.calendarParts?.[1].method).toBe("REPLY");
      expect(email.calendarParts?.[1].content).toContain("METHOD:REPLY");
    });

    it("decodes content per the part's charset and uppercases the iTIP method", async () => {
      const latin1Ics = Buffer.from(
        "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nSUMMARY:Café à Paris\r\nEND:VCALENDAR",
        "latin1",
      );
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockResolvedValueOnce(
        parsedWithCalendar([
          {
            contentType: "text/calendar",
            filename: undefined,
            size: latin1Ics.length,
            content: latin1Ics,
          },
        ]),
      );
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "text/calendar",
              part: "2",
              size: 96,
              encoding: "quoted-printable",
              parameters: { charset: "iso-8859-1", method: "request" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.calendarParts?.[0].content).toContain("Café à Paris");
      expect(email.calendarParts?.[0].method).toBe("REQUEST");
    });

    it("correlates decoded content with real mailparser output for an inline invite", async () => {
      const b64 = Buffer.from(ICS, "utf-8").toString("base64");
      const raw = [
        "From: organizer@test.com",
        "To: attendee@test.com",
        "Subject: Invitation",
        "MIME-Version: 1.0",
        'Content-Type: multipart/alternative; boundary="XYZ"',
        "",
        "--XYZ",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "You are invited.",
        "--XYZ",
        "Content-Type: text/calendar; charset=utf-8; method=REQUEST",
        "Content-Transfer-Encoding: base64",
        "",
        b64,
        "--XYZ--",
        "",
      ].join("\r\n");

      // Route the module mock to the real parser for this one call, so the
      // document-order correlation is exercised against actual MIME parsing.
      const { simpleParser } = await import("mailparser");
      vi.mocked(simpleParser).mockImplementationOnce(async (src: any) => {
        const actual = await vi.importActual<typeof import("mailparser")>("mailparser");
        return actual.simpleParser(src) as any;
      });
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from(raw),
        bodyStructure: {
          type: "multipart/alternative",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "text/calendar",
              part: "2",
              size: b64.length,
              encoding: "base64",
              parameters: { charset: "utf-8", method: "REQUEST" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.textBody).toContain("You are invited.");
      expect(email.hasAttachments).toBe(true);
      expect(email.calendarParts).toHaveLength(1);
      expect(email.calendarParts?.[0].partId).toBe("2");
      expect(email.calendarParts?.[0].method).toBe("REQUEST");
      expect(email.calendarParts?.[0].content).toContain("SUMMARY:Planning sync");
    });

    it("omits calendarParts entirely for emails without calendar parts", async () => {
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw"),
        bodyStructure: {
          type: "multipart/mixed",
          childNodes: [
            { type: "text/plain", part: "1", size: 20 },
            {
              type: "application/pdf",
              part: "2",
              size: 1024,
              disposition: "attachment",
              dispositionParameters: { filename: "doc.pdf" },
            },
          ],
        },
      });

      const email = await service.fetchEmail("INBOX", 42);
      expect(email.calendarParts).toBeUndefined();
    });

    it("search summaries report hasAttachments for inline calendar invitations", async () => {
      mockSearch.mockResolvedValueOnce([7]);
      mockFetch.mockReturnValueOnce(
        (async function* () {
          yield {
            uid: 7,
            envelope: {
              messageId: "<invite@test.com>",
              subject: "Invitation",
              from: [{ address: "organizer@test.com", name: "Organizer" }],
              to: [{ address: "attendee@test.com", name: "Attendee" }],
              date: new Date("2026-08-10"),
            },
            flags: new Set([]),
            bodyStructure: {
              type: "multipart/alternative",
              childNodes: [
                { type: "text/plain", part: "1", size: 20 },
                {
                  type: "text/calendar",
                  part: "2",
                  size: 228,
                  encoding: "base64",
                  parameters: { method: "REQUEST" },
                },
              ],
            },
          };
        })(),
      );

      const results = await service.searchEmails("INBOX", { subject: "Invitation" });
      expect(results).toHaveLength(1);
      expect(results[0].hasAttachments).toBe(true);
    });
  });

  describe("moveEmails", () => {
    it("moves emails to destination folder", async () => {
      mockMessageMove.mockResolvedValueOnce({ destination: "Archive" });

      await service.moveEmails("INBOX", [101, 102], "Archive");
      expect(mockMessageMove).toHaveBeenCalledWith("101,102", "Archive", {
        uid: true,
      });
    });
  });

  describe("bulk UID sets", () => {
    it("moves a large selection in several commands, each with a compact set", async () => {
      const uids = Array.from({ length: 3000 }, (_, i) => i * 2 + 1); // no runs to compress
      await service.moveEmails("INBOX", uids, "Archive");

      expect(mockMessageMove.mock.calls.length).toBeGreaterThan(1);
      const moved = mockMessageMove.mock.calls.flatMap(([set]) => set.split(",").map(Number));
      expect(moved).toEqual(uids);
      for (const [set] of mockMessageMove.mock.calls) expect(set.length).toBeLessThanOrEqual(4000);
    });

    it("writes consecutive UIDs as a range", async () => {
      await service.markEmails("INBOX", [5, 1, 2, 3, 4], ["\\Seen"], "add");
      expect(mockMessageFlagsAdd).toHaveBeenCalledWith("1:5", ["\\Seen"], { uid: true });
    });
  });

  describe("matchEmails", () => {
    const message = (uid: number, subject: string, date: string) => ({
      uid,
      envelope: {
        subject,
        from: [{ address: "a@test.com" }],
        to: [],
        date: new Date(date),
        messageId: `<${uid}@test.com>`,
      },
      flags: new Set<string>(),
      bodyStructure: { type: "text/plain" },
    });

    it("returns every matching UID and fetches nothing without a sample", async () => {
      mockSearch.mockResolvedValueOnce([9, 3, 7]);
      const result = await service.matchEmails("INBOX", { from: "a@test.com" });

      expect(result).toEqual({ uids: [3, 7, 9], sample: [] });
      expect(mockSearch).toHaveBeenCalledWith({ from: "a@test.com" }, { uid: true });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("samples the newest matches, by UID where the server has no SORT", async () => {
      mockSearch.mockResolvedValueOnce([1, 2, 3, 4]);
      mockFetch.mockReturnValueOnce(
        (async function* () {
          // FETCH answers in sequence order, whatever order it was asked in.
          yield message(3, "Third", "2026-12-03T00:00:00Z");
          yield message(4, "Fourth", "2026-12-04T00:00:00Z");
        })(),
      );

      const result = await service.matchEmails("INBOX", { from: "a" }, 2);

      expect(result.uids).toEqual([1, 2, 3, 4]);
      expect(mockFetch).toHaveBeenCalledWith("4,3", expect.anything(), { uid: true });
      expect(result.sample.map((m) => m.uid)).toEqual([4, 3]);
    });

    it("intersects a query that needs several searches", async () => {
      mockSearch.mockResolvedValueOnce([1, 2, 3]).mockResolvedValueOnce([2, 3, 4]);
      const result = await service.matchEmails("INBOX", { subject: "weekly report" });
      expect(result.uids).toEqual([2, 3]);
    });
  });

  describe("archiveEmails", () => {
    it("marks the messages read, then moves them, on one connection", async () => {
      const order: string[] = [];
      mockMessageFlagsAdd.mockImplementationOnce(async () => {
        order.push("seen");
        return true;
      });
      mockMessageMove.mockImplementationOnce(async () => {
        order.push("move");
        return { destination: "Archive" };
      });

      await service.archiveEmails("INBOX", [4, 5], "Archive");

      expect(mockMessageFlagsAdd).toHaveBeenCalledWith("4,5", ["\\Seen"], { uid: true });
      expect(mockMessageMove).toHaveBeenCalledWith("4,5", "Archive", { uid: true });
      expect(order).toEqual(["seen", "move"]);
      expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    it("does not move anything when the server refuses the read flag", async () => {
      mockMessageFlagsAdd.mockResolvedValueOnce(false);
      await expect(service.archiveEmails("INBOX", [4], "Archive")).rejects.toThrow(/\\Seen/);
      expect(mockMessageMove).not.toHaveBeenCalled();
    });

    it("fails when the move is refused", async () => {
      mockMessageMove.mockResolvedValueOnce(false);
      await expect(service.archiveEmails("INBOX", [4], "Archive")).rejects.toThrow(/Archive/);
    });
  });

  describe("getSpecialUseFolder for \\Archive", () => {
    it("finds the archive by its special-use flag", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox" },
        { path: "Saved", specialUse: "\\Archive" },
      ]);
      expect(await service.getSpecialUseFolder("\\Archive")).toBe("Saved");
    });

    it("does not take a folder that is only named Archive", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox" },
        { path: "Archive" },
      ]);
      await expect(service.getSpecialUseFolder("\\Archive")).rejects.toThrow(/Archive/);
    });
  });

  describe("markEmails", () => {
    it("adds flags to emails", async () => {
      await service.markEmails("INBOX", [101], ["\\Seen"], "add");
      expect(mockMessageFlagsAdd).toHaveBeenCalledWith("101", ["\\Seen"], { uid: true });
    });

    it("removes flags from emails", async () => {
      await service.markEmails("INBOX", [101], ["\\Seen"], "remove");
      expect(mockMessageFlagsRemove).toHaveBeenCalledWith("101", ["\\Seen"], { uid: true });
    });
  });

  describe("deleteEmails", () => {
    it("moves to Trash by default", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox", delimiter: "/" },
        { path: "Trash", specialUse: "\\Trash", delimiter: "/" },
      ]);
      mockMessageMove.mockResolvedValueOnce({ destination: "Trash" });

      await service.deleteEmails("INBOX", [101]);
      expect(mockMessageMove).toHaveBeenCalledWith("101", "Trash", {
        uid: true,
      });
    });

    it("permanently deletes when permanent flag set", async () => {
      await service.deleteEmails("INBOX", [101], true);
      expect(mockMessageDelete).toHaveBeenCalledWith("101", {
        uid: true,
      });
    });

    it("deleteEmails (non-permanent) moves to the special-use trash folder, not hardcoded 'Trash'", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox", delimiter: "/" },
        { path: "Deleted Items", specialUse: "\\Trash", delimiter: "/" },
      ]);
      await service.deleteEmails("INBOX", [1, 2], false);
      expect(mockMessageMove).toHaveBeenCalledWith("1,2", "Deleted Items", { uid: true });
    });
  });

  describe("copyEmails", () => {
    beforeEach(() => {
      mockMessageCopy.mockResolvedValue({ path: "INBOX", destination: "Archive" });
    });

    it("copies a UID range to the destination", async () => {
      await service.copyEmails("INBOX", [1, 2, 3], "Archive");
      expect(mockMessageCopy).toHaveBeenCalledWith("1,2,3", "Archive", { uid: true });
    });

    it("maps source UIDs to destination UIDs when the server has UIDPLUS", async () => {
      mockMessageCopy.mockResolvedValueOnce({
        path: "INBOX",
        destination: "Archive",
        uidMap: new Map([
          [1, 101],
          [2, 102],
        ]),
      });

      const result = await service.copyEmails("INBOX", [1, 2], "Archive");
      expect(result).toEqual([
        { uid: 1, destinationUid: 101 },
        { uid: 2, destinationUid: 102 },
      ]);
    });

    it("returns no mapping when the server omits UIDPLUS data", async () => {
      const result = await service.copyEmails("INBOX", [1, 2], "Archive");
      expect(result).toBeUndefined();
    });

    it("throws when the server refuses the COPY", async () => {
      // imapflow's copy command catches a server NO (e.g. [TRYCREATE] for a
      // missing destination) and resolves `false` rather than throwing, so a
      // refusal must not be mistaken for a copy with no UIDPLUS data.
      mockMessageCopy.mockResolvedValueOnce(false);
      await expect(service.copyEmails("INBOX", [1], "Nope")).rejects.toThrow(/Copy to Nope failed/);
    });

    it("throws when imapflow answers with undefined", async () => {
      // The same command returns undefined when its own preconditions fail.
      mockMessageCopy.mockResolvedValueOnce(undefined as never);
      await expect(service.copyEmails("INBOX", [1], "Archive")).rejects.toThrow(
        /Copy to Archive failed/,
      );
    });

    it("releases the mailbox lock and logs out when the copy fails", async () => {
      const release = vi.fn();
      mockGetMailboxLock.mockResolvedValueOnce({ release });
      mockMessageCopy.mockRejectedValueOnce(new Error("TRYCREATE"));

      await expect(service.copyEmails("INBOX", [1], "Nope")).rejects.toThrow();
      expect(release).toHaveBeenCalled();
      expect(mockLogout).toHaveBeenCalled();
    });
  });

  describe("fetchThread", () => {
    const envelopeFor = (messageId: string, date: string, subject = "Budget") => ({
      messageId,
      subject,
      date: new Date(date),
      from: [{ address: "ada@example.com", name: "Ada" }],
      to: [{ address: "user@test.com" }],
    });

    /** One FETCH response per uid, streamed the way imapflow streams them. */
    const streamMessages = (messages: any[]) => {
      mockFetch.mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {
          for (const msg of messages) yield msg;
        },
      }));
    };

    beforeEach(() => {
      mockFetchOne.mockReset();
      mockFetch.mockReset();
      mockSearch.mockReset();
    });

    it("skips another client's flag change arriving among the results", async () => {
      const envelope = envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z");
      mockFetchOne.mockResolvedValueOnce({ uid: 3, envelope });
      mockSearch.mockResolvedValue([3]);
      streamMessages([
        { seq: 9, flags: new Set(["\\Seen"]) },
        { uid: 3, envelope, flags: new Set() },
      ]);

      const result = await service.fetchThread("INBOX", 3, ["INBOX"]);
      expect(result.messages.map((m) => m.uid)).toEqual([3]);
    });

    it("walks References: searches for the root id and everything citing it", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(["\\Seen"]),
        headers: Buffer.from("References: <root@test.com> <mid@test.com>\r\n"),
      });
      mockSearch.mockResolvedValue([3, 7]);
      streamMessages([
        {
          uid: 3,
          envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
          flags: new Set(),
        },
        {
          uid: 7,
          envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
          flags: new Set(),
        },
      ]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX"]);

      expect(result.rootMessageId).toBe("<root@test.com>");
      expect(mockSearch).toHaveBeenCalledWith(
        {
          or: [
            { header: { "message-id": "<root@test.com>" } },
            { header: { references: "<root@test.com>" } },
            { header: { "in-reply-to": "<root@test.com>" } },
          ],
        },
        { uid: true },
      );
      expect(result.messages.map((m) => m.messageId)).toEqual([
        "<root@test.com>",
        "<reply@test.com>",
      ]);
      expect(result.messages.every((m) => m.folder === "INBOX")).toBe(true);
    });

    it("treats the anchor as the root when it cites nothing", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 3,
        envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("\r\n"),
      });
      mockSearch.mockResolvedValue([3]);
      streamMessages([
        {
          uid: 3,
          envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
          flags: new Set(),
        },
      ]);

      const result = await service.fetchThread("INBOX", 3, ["INBOX"]);
      expect(result.rootMessageId).toBe("<root@test.com>");
    });

    it("unfolds a References header split across continuation lines", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("References: <root@test.com>\r\n\t<mid@test.com>\r\n"),
      });
      mockSearch.mockResolvedValue([]);
      streamMessages([]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX"]);
      expect(result.rootMessageId).toBe("<root@test.com>");
    });

    it("prefers a server-side thread id over the References walk", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        threadId: "thread-42",
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("References: <root@test.com>\r\n"),
      });
      mockSearch.mockResolvedValue([3, 7]);
      streamMessages([
        {
          uid: 3,
          envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
          flags: new Set(),
        },
        {
          uid: 7,
          envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
          flags: new Set(),
        },
      ]);

      await service.fetchThread("INBOX", 7, ["INBOX"]);
      expect(mockSearch).toHaveBeenCalledWith({ threadId: "thread-42" }, { uid: true });
    });

    it("merges folders, de-duplicates by Message-ID and orders oldest first", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("References: <root@test.com>\r\n"),
      });
      mockSearch.mockResolvedValue([1]);
      // INBOX holds the root; Sent holds our reply plus a second copy of the
      // root that a client filed there.
      streamMessages([
        {
          uid: 1,
          envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
          flags: new Set(),
        },
      ]);
      streamMessages([
        {
          uid: 9,
          envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
          flags: new Set(),
        },
        {
          uid: 10,
          envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
          flags: new Set(),
        },
      ]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX", "Sent"]);

      expect(result.messages.map((m) => [m.folder, m.messageId])).toEqual([
        ["INBOX", "<root@test.com>"],
        ["Sent", "<reply@test.com>"],
      ]);
    });

    it("falls back to In-Reply-To when the anchor carries no References", async () => {
      // Plenty of mailers send a reply with In-Reply-To and no References at
      // all; anchoring on one of those must not make it its own root.
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("In-Reply-To: <root@test.com>\r\n"),
      });
      mockSearch.mockResolvedValue([]);
      streamMessages([]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX"]);
      expect(result.rootMessageId).toBe("<root@test.com>");
    });

    it("prefers References over In-Reply-To when both are present", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from(
          "References: <root@test.com> <mid@test.com>\r\nIn-Reply-To: <mid@test.com>\r\n",
        ),
      });
      mockSearch.mockResolvedValue([]);
      streamMessages([]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX"]);
      expect(result.rootMessageId).toBe("<root@test.com>");
    });

    it("does not confuse In-Reply-To with References when reading either", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("In-Reply-To: <parent@test.com>\r\n"),
      });
      mockSearch.mockResolvedValue([]);
      streamMessages([]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX"]);
      // Not the anchor's own id, which is what a name-prefix mismatch would give.
      expect(result.rootMessageId).toBe("<parent@test.com>");
    });

    it("surfaces a search failure instead of reporting an empty thread", async () => {
      // A server that rejects SEARCH HEADER, or a connection that drops
      // mid-fetch, must not look like a conversation with no messages in it.
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("References: <root@test.com>\r\n"),
      });
      mockSearch.mockRejectedValueOnce(new Error("BAD Unsupported search key"));

      await expect(service.fetchThread("INBOX", 7, ["INBOX"])).rejects.toThrow();
    });

    it("keeps going when one folder cannot be opened", async () => {
      mockFetchOne.mockResolvedValueOnce({
        uid: 7,
        envelope: envelopeFor("<reply@test.com>", "2026-03-02T10:00:00Z"),
        flags: new Set(),
        headers: Buffer.from("References: <root@test.com>\r\n"),
      });
      mockGetMailboxLock
        .mockResolvedValueOnce({ release: vi.fn() })
        .mockResolvedValueOnce({ release: vi.fn() })
        .mockRejectedValueOnce(new Error("Mailbox does not exist"));
      mockSearch.mockResolvedValue([1]);
      streamMessages([
        {
          uid: 1,
          envelope: envelopeFor("<root@test.com>", "2026-03-01T10:00:00Z"),
          flags: new Set(),
        },
      ]);

      const result = await service.fetchThread("INBOX", 7, ["INBOX", "Ghost"]);
      expect(result.messages).toHaveLength(1);
    });

    it("throws EMAIL_NOT_FOUND when the anchor UID is not there", async () => {
      mockFetchOne.mockResolvedValueOnce(null);
      await expect(service.fetchThread("INBOX", 99, ["INBOX"])).rejects.toThrow(/not found/);
    });
  });

  describe("searchEmails with server-side SORT", () => {
    /** Answers UID SORT with `uids`, in the order the server would. */
    const serverSorts = (uids: number[]) => {
      mockExec.mockImplementation(async (_command, _attributes, options: any) => {
        await options.untagged.SORT({ attributes: uids.map((u) => ({ value: String(u) })) });
        return { next: vi.fn() };
      });
    };

    const streamSummaries = (uids: number[]) => {
      mockFetch.mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {
          // Deliberately ascending — FETCH streams in sequence order, not in
          // the order of the UID set it was handed.
          for (const uid of [...uids].sort((a, b) => a - b)) {
            yield {
              uid,
              envelope: {
                messageId: `<${uid}@test.com>`,
                subject: `Subject ${uid}`,
                date: new Date("2026-03-04T12:00:00Z"),
                from: [{ address: "sender@test.com" }],
                to: [],
              },
              flags: new Set(),
            };
          }
        },
      }));
    };

    beforeEach(() => {
      mockCapabilities.clear();
      mockCapabilities.set("SORT", true);
      mockExec.mockReset();
      mockFetch.mockReset();
      mockSearch.mockReset();
    });

    afterEach(() => {
      mockCapabilities.clear();
    });

    it("issues UID SORT and keeps the server's order", async () => {
      serverSorts([30, 10, 20]);
      streamSummaries([30, 10, 20]);

      const result = await service.searchEmails("INBOX", {}, { limit: 10 });

      expect(mockExec).toHaveBeenCalledWith("UID SORT", expect.any(Array), expect.any(Object));
      expect(mockSearch).not.toHaveBeenCalled();
      expect(result.map((r) => r.uid)).toEqual([30, 10, 20]);
    });

    it("asks for REVERSE on a descending sort and not on an ascending one", async () => {
      serverSorts([1]);
      streamSummaries([1]);
      await service.searchEmails("INBOX", {}, { sortBy: "date", sortOrder: "desc" });
      expect(mockExec.mock.calls[0][1][0]).toEqual([
        { type: "ATOM", value: "REVERSE" },
        { type: "ATOM", value: "DATE" },
      ]);

      mockExec.mockClear();
      streamSummaries([1]);
      await service.searchEmails("INBOX", {}, { sortBy: "subject", sortOrder: "asc" });
      expect(mockExec.mock.calls[0][1][0]).toEqual([{ type: "ATOM", value: "SUBJECT" }]);
    });

    it("sends the UTF-8 charset and an ALL key for an unfiltered search", async () => {
      serverSorts([1]);
      streamSummaries([1]);

      await service.searchEmails("INBOX", {}, {});

      const attributes = mockExec.mock.calls[0][1];
      expect(attributes[1]).toEqual({ type: "ATOM", value: "UTF-8" });
      expect(attributes[2]).toEqual({ type: "ATOM", value: "ALL" });
    });

    it("fetches only the requested page, not the whole result set", async () => {
      serverSorts([1, 2, 3, 4, 5, 6]);
      streamSummaries([3, 4]);

      const result = await service.searchEmails("INBOX", {}, { offset: 2, limit: 2 });

      expect(mockFetch.mock.calls[0][0]).toBe("3,4");
      expect(result.map((r) => r.uid)).toEqual([3, 4]);
    });

    it("returns nothing, without fetching, when the page is past the end", async () => {
      serverSorts([1, 2]);

      const result = await service.searchEmails("INBOX", {}, { offset: 50, limit: 10 });

      expect(result).toEqual([]);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("is exact past 1000 results, where the client-side path approximates", async () => {
      const uids = Array.from({ length: 1500 }, (_, i) => 1500 - i);
      serverSorts(uids);
      streamSummaries([1400, 1399]);

      const result = await service.searchEmails("INBOX", {}, { offset: 100, limit: 2 });

      expect(result.map((r) => r.uid)).toEqual([1400, 1399]);
    });

    it("falls back to client-side sorting when the server rejects SORT", async () => {
      mockExec.mockRejectedValue(new Error("BADCHARSET"));
      mockSearch.mockResolvedValue([5]);
      streamSummaries([5]);

      const result = await service.searchEmails("INBOX", {}, {});

      expect(mockSearch).toHaveBeenCalled();
      expect(result.map((r) => r.uid)).toEqual([5]);
    });

    it("does not issue SORT at all when the server does not advertise it", async () => {
      mockCapabilities.clear();
      mockSearch.mockResolvedValue([5]);
      streamSummaries([5]);

      await service.searchEmails("INBOX", {}, {});

      expect(mockExec).not.toHaveBeenCalled();
      expect(mockSearch).toHaveBeenCalled();
    });

    it("intersects multi-term criteria while keeping the sorted order", async () => {
      // Two subject tokens compile to two criteria objects, so two SORTs.
      const perCall = [
        [30, 10, 20],
        [10, 30],
      ];
      let call = 0;
      mockExec.mockImplementation(async (_command, _attributes, options: any) => {
        const uids = perCall[call++] ?? [];
        await options.untagged.SORT({ attributes: uids.map((u) => ({ value: String(u) })) });
        return { next: vi.fn() };
      });
      streamSummaries([30, 10]);

      const result = await service.searchEmails("INBOX", { subject: "budget report" }, {});

      expect(mockExec).toHaveBeenCalledTimes(2);
      expect(result.map((r) => r.uid)).toEqual([30, 10]);
    });
  });

  describe("createFolder", () => {
    it("creates a new IMAP folder", async () => {
      await service.createFolder("Projects/Work");
      expect(mockMailboxCreate).toHaveBeenCalledWith("Projects/Work");
    });
  });

  describe("renameFolder", () => {
    beforeEach(() => {
      mockMailboxRename.mockResolvedValue({ path: "Projects/Work", newPath: "Projects/Clients" });
    });

    it("renames an IMAP folder", async () => {
      const result = await service.renameFolder("Projects/Work", "Projects/Clients");
      expect(mockMailboxRename).toHaveBeenCalledWith("Projects/Work", "Projects/Clients");
      expect(result).toEqual({ path: "Projects/Work", newPath: "Projects/Clients" });
    });

    it("reports the paths the server echoed, not the ones requested", async () => {
      // A server may normalise the hierarchy delimiter or the personal-namespace
      // prefix, so the RENAME response is the authority on where the folder is.
      mockMailboxRename.mockResolvedValueOnce({ path: "INBOX.Work", newPath: "INBOX.Clients" });
      const result = await service.renameFolder("Work", "Clients");
      expect(result).toEqual({ path: "INBOX.Work", newPath: "INBOX.Clients" });
    });

    it("falls back to the requested paths when the server echoes nothing", async () => {
      mockMailboxRename.mockResolvedValueOnce(undefined as never);
      const result = await service.renameFolder("Work", "Clients");
      expect(result).toEqual({ path: "Work", newPath: "Clients" });
    });

    it("drops the special-use cache so a renamed Sent folder is re-resolved", async () => {
      mockList.mockResolvedValue([
        { path: "Sent", specialUse: "\\Sent", delimiter: "/" },
        { path: "Archive/Sent", specialUse: "\\Sent", delimiter: "/" },
      ]);
      expect(await service.getSpecialUseFolder("\\Sent")).toBe("Sent");

      await service.renameFolder("Sent", "Archive/Sent");

      mockList.mockResolvedValue([{ path: "Archive/Sent", specialUse: "\\Sent", delimiter: "/" }]);
      expect(await service.getSpecialUseFolder("\\Sent")).toBe("Archive/Sent");
    });

    it("logs out even when the rename fails", async () => {
      mockMailboxRename.mockRejectedValueOnce(new Error("ALREADYEXISTS"));
      await expect(service.renameFolder("Work", "Clients")).rejects.toThrow();
      expect(mockLogout).toHaveBeenCalled();
    });
  });

  describe("deleteFolder", () => {
    beforeEach(() => {
      mockMailboxDelete.mockResolvedValue({ path: "Projects/Work" });
    });

    it("deletes an IMAP folder", async () => {
      await service.deleteFolder("Projects/Work");
      expect(mockMailboxDelete).toHaveBeenCalledWith("Projects/Work");
    });

    it("drops the special-use cache so a deleted Sent folder is re-resolved", async () => {
      mockList.mockResolvedValue([
        { path: "Sent", specialUse: "\\Sent", delimiter: "/" },
        { path: "Sent Messages", delimiter: "/" },
      ]);
      expect(await service.getSpecialUseFolder("\\Sent")).toBe("Sent");

      await service.deleteFolder("Sent");

      mockList.mockResolvedValue([{ path: "Sent Messages", delimiter: "/" }]);
      expect(await service.getSpecialUseFolder("\\Sent")).toBe("Sent Messages");
    });

    it("logs out even when the delete fails", async () => {
      mockMailboxDelete.mockRejectedValueOnce(new Error("NONEXISTENT"));
      await expect(service.deleteFolder("Ghost")).rejects.toThrow();
      expect(mockLogout).toHaveBeenCalled();
    });
  });

  describe("downloadAttachment", () => {
    it("downloads attachment by part ID", async () => {
      const content = Buffer.from("attachment-data");
      mockDownload.mockResolvedValueOnce({
        meta: {
          contentType: "application/pdf",
          filename: "doc.pdf",
          expectedSize: 1024,
        },
        content: {
          read: () => content,
          [Symbol.asyncIterator]: async function* () {
            yield content;
          },
        },
      });

      const result = await service.downloadAttachment("INBOX", 12345, "2");
      expect(result.filename).toBe("doc.pdf");
      expect(result.contentType).toBe("application/pdf");
      expect(mockDownload).toHaveBeenCalledWith("12345", "2", {
        uid: true,
        chunkSize: 1024 * 1024,
      });
    });

    it.each([
      { limit: 256 * 1024, chunkSize: 384 * 1024 },
      { limit: 1, chunkSize: 64 * 1024 },
      { limit: 25 * 1024 * 1024, chunkSize: 1024 * 1024 },
    ])("sizes the chunk to a $limit byte ceiling", async ({ limit, chunkSize }) => {
      // No size to pre-check, so only the chunk bounds how far a fetch overshoots.
      mockFetchOne.mockResolvedValueOnce({ uid: 12345, bodyStructure: undefined });
      mockDownload.mockResolvedValueOnce({
        meta: { contentType: "text/csv", filename: "a.csv" },
        content: Readable.from([Buffer.from("x")]),
      });

      await service.downloadAttachment("INBOX", 12345, "2", limit);

      expect(mockDownload).toHaveBeenLastCalledWith("12345", "2", {
        uid: true,
        chunkSize,
        maxBytes: limit + 1,
      });
    });

    /**
     * A stream that records whether anything read from it. The ceiling's whole
     * value is that an oversized attachment is not pulled across the wire, so
     * "did we iterate" is the assertion that matters, not just the return shape.
     */
    const countingStream = (content: Buffer) => {
      const state = { drained: false, destroyed: false };
      return {
        state,
        stream: {
          destroy: () => {
            state.destroyed = true;
          },
          [Symbol.asyncIterator]: async function* () {
            state.drained = true;
            yield content;
          },
        },
      };
    };

    /**
     * imapflow's download meta.expectedSize is the message's RFC822.SIZE, not
     * the part's (#131), so these mocks give it a whole-message value and the
     * part's own size only through BODYSTRUCTURE, as a real server does.
     */
    const MESSAGE_SIZE = 50_000_000;
    const structureWith = (part: { size?: number; encoding?: string }) => ({
      uid: 12345,
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/plain", size: 120, encoding: "7bit" },
          {
            type: "multipart/mixed",
            part: "2",
            childNodes: [{ part: "2.1", type: "application/pdf", ...part }],
          },
        ],
      },
    });

    it("reports the decoded length, not the whole message's size (#131)", async () => {
      const { stream } = countingStream(Buffer.from("x".repeat(70)));
      mockDownload.mockResolvedValueOnce({
        meta: { contentType: "text/plain", filename: "smoke.txt", expectedSize: 3455 },
        content: stream,
      });

      const result = await service.downloadAttachment("INBOX", 12345, "2");

      expect(result.size).toBe(70);
    });

    it("embeds a small attachment of a large message under the ceiling (#131)", async () => {
      mockFetchOne.mockResolvedValueOnce(structureWith({ size: 98, encoding: "base64" }));
      const { state, stream } = countingStream(Buffer.from("small"));
      mockDownload.mockResolvedValueOnce({
        meta: { contentType: "text/plain", filename: "note.txt", expectedSize: MESSAGE_SIZE },
        content: stream,
      });

      const result = await service.downloadAttachment("INBOX", 12345, "2.1", 1024);

      expect(result).toMatchObject({ oversized: false, size: 5 });
      expect(result.content?.toString()).toBe("small");
      expect(state.drained).toBe(true);
      // imapflow's own limiter stops fetching once one byte past the ceiling arrives.
      expect(mockDownload).toHaveBeenCalledWith("12345", "2.1", {
        uid: true,
        chunkSize: 64 * 1024,
        maxBytes: 1025,
      });
    });

    it("leaves an attachment whose BODYSTRUCTURE size is over the ceiling on the server", async () => {
      // 8000 base64 bytes decode to at least floor(8000 * 8 / 11) - 2 = 5816 bytes.
      mockFetchOne.mockResolvedValueOnce(structureWith({ size: 8000, encoding: "base64" }));
      mockDownload.mockClear();

      const result = await service.downloadAttachment("INBOX", 12345, "2.1", 1024);

      expect(result).toMatchObject({ oversized: true, size: 5816 });
      expect(result.content).toBeUndefined();
      expect(mockDownload).not.toHaveBeenCalled();
    });

    it("refuses what the limiter caught when BODYSTRUCTURE under-estimated it", async () => {
      // Pre-check says it fits; the decoded stream says otherwise. The stream wins.
      mockFetchOne.mockResolvedValueOnce(structureWith({ size: 1000, encoding: "base64" }));
      const { stream } = countingStream(Buffer.from("x".repeat(1025)));
      mockDownload.mockResolvedValueOnce({
        meta: { contentType: "application/pdf", filename: "big.pdf", expectedSize: MESSAGE_SIZE },
        content: stream,
      });

      const result = await service.downloadAttachment("INBOX", 12345, "2.1", 1024);

      expect(result).toMatchObject({ oversized: true });
      expect(result.content).toBeUndefined();
    });

    it("still enforces the ceiling when the server gives no BODYSTRUCTURE size", async () => {
      mockFetchOne.mockResolvedValueOnce(structureWith({}));
      const { stream } = countingStream(Buffer.from("x".repeat(1025)));
      mockDownload.mockResolvedValueOnce({
        meta: { contentType: "application/pdf", filename: "big.pdf" },
        content: stream,
      });

      const result = await service.downloadAttachment("INBOX", 12345, "2.1", 1024);

      expect(result).toMatchObject({ oversized: true, size: 1025, sizeIsLowerBound: true });
    });

    it("does not pre-refuse a quoted-printable part whose encoded size is over but decoded fits", async () => {
      // QP inflates non-ASCII text up to 3x, so its encoded size is no lower bound.
      mockFetchOne.mockResolvedValueOnce(
        structureWith({ size: 3000, encoding: "quoted-printable" }),
      );
      const { stream } = countingStream(Buffer.from("é".repeat(400))); // 800 decoded bytes
      mockDownload.mockResolvedValueOnce({
        meta: { contentType: "text/calendar", filename: "invite.ics", expectedSize: MESSAGE_SIZE },
        content: stream,
      });

      const result = await service.downloadAttachment("INBOX", 12345, "2.1", 1024);

      expect(result).toMatchObject({ oversized: false, size: 800 });
      expect(mockDownload).toHaveBeenCalled();
    });

    it("reports an exact size, not a lower bound, when the pre-check refuses", async () => {
      mockFetchOne.mockResolvedValueOnce(structureWith({ size: 8000, encoding: "base64" }));
      const result = await service.downloadAttachment("INBOX", 12345, "2.1", 1024);
      expect(result.oversized && result.sizeIsLowerBound).toBeFalsy();
    });
  });

  describe("fetchRawEmail", () => {
    it("returns raw email source as string", async () => {
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("From: test@test.com\r\nSubject: Test\r\n\r\nBody"),
      });

      const raw = await service.fetchRawEmail("INBOX", 12345);
      expect(raw).toContain("From: test@test.com");
      expect(raw).toContain("Subject: Test");
    });

    it("skips the body fetch for a message over the ceiling", async () => {
      // RFC822.SIZE is one cheap FETCH item, so an oversized .eml is identified
      // without the source ever crossing the wire.
      mockFetchOne.mockResolvedValueOnce({ size: 5_000_000 });

      const result = await service.fetchRawEmail("INBOX", 12345, 1024);

      expect(result).toEqual({ size: 5_000_000, oversized: true });
      expect(mockFetchOne).toHaveBeenCalledTimes(1);
      expect(mockFetchOne).toHaveBeenCalledWith("12345", { size: true }, { uid: true });
    });

    it("fetches the source when the message fits", async () => {
      mockFetchOne
        .mockResolvedValueOnce({ size: 41 })
        .mockResolvedValueOnce({ source: Buffer.from("From: test@test.com\r\n\r\nBody") });

      const result = await service.fetchRawEmail("INBOX", 12345, 1024);

      expect(result).toMatchObject({ oversized: false });
      expect(result.source).toContain("From: test@test.com");
      expect(mockFetchOne).toHaveBeenCalledTimes(2);
    });

    it("still enforces the ceiling when the server withholds RFC822.SIZE", async () => {
      mockFetchOne
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ source: Buffer.from("x".repeat(4096)) });

      const result = await service.fetchRawEmail("INBOX", 12345, 1024);

      expect(result).toEqual({ size: 4096, oversized: true });
    });
  });

  describe("getFolderStatus", () => {
    it("returns total and unseen counts", async () => {
      mockStatus.mockResolvedValueOnce({ messages: 42, unseen: 5 });

      const result = await service.getFolderStatus("INBOX");
      expect(result).toEqual({ total: 42, unseen: 5 });
      expect(mockStatus).toHaveBeenCalledWith("INBOX", {
        messages: true,
        unseen: true,
      });
    });

    it("does not require a mailbox lock", async () => {
      mockStatus.mockResolvedValueOnce({ messages: 0, unseen: 0 });

      await service.getFolderStatus("INBOX");
      expect(mockGetMailboxLock).not.toHaveBeenCalled();
    });
  });

  describe("appendMessage", () => {
    it("appends a raw message to a folder with flags", async () => {
      mockAppend.mockResolvedValueOnce({ uid: 123 });

      const raw = Buffer.from("Subject: Test\r\n\r\nHello");
      const result = await service.appendMessage("Sent", raw, ["\\Seen"]);

      expect(result).toEqual({ uid: 123 });
      expect(mockAppend).toHaveBeenCalledWith("Sent", raw, ["\\Seen"]);
    });

    it("returns uid 0 when server does not support UIDPLUS", async () => {
      mockAppend.mockResolvedValueOnce(false);

      const raw = Buffer.from("Subject: Test\r\n\r\nHello");
      const result = await service.appendMessage("Drafts", raw, ["\\Draft", "\\Seen"]);

      expect(result).toEqual({ uid: 0 });
    });
  });

  describe("fetchRawSource", () => {
    it("fetches raw RFC 822 source as Buffer", async () => {
      const rawContent = Buffer.from("Subject: Test\r\n\r\nHello world");
      mockFetchOne.mockResolvedValueOnce({
        source: rawContent,
        uid: 42,
      });

      const result = await service.fetchRawSource("INBOX", 42);
      expect(result).toEqual(rawContent);
    });

    it("throws EMAIL_NOT_FOUND for missing UID", async () => {
      mockFetchOne.mockResolvedValueOnce(null);

      await expect(service.fetchRawSource("INBOX", 999)).rejects.toThrow("not found");
    });
  });

  describe("fetchDraft", () => {
    it("returns the source and flags of one message", async () => {
      const source = Buffer.from("Subject: Draft\r\n\r\nBody");
      mockFetchOne.mockResolvedValueOnce({ source, flags: new Set(["\\Draft", "\\Seen"]) });

      const draft = await service.fetchDraft("Drafts", 7);

      expect(draft).toEqual({ source, flags: ["\\Draft", "\\Seen"] });
      expect(mockFetchOne).toHaveBeenCalledWith("7", { source: true, flags: true }, { uid: true });
    });

    it("throws EMAIL_NOT_FOUND for a missing UID", async () => {
      mockFetchOne.mockResolvedValueOnce(null);
      await expect(service.fetchDraft("Drafts", 999)).rejects.toMatchObject({
        code: "EMAIL_NOT_FOUND",
      });
    });
  });

  describe("replaceDraft", () => {
    const raw = Buffer.from("Message-ID: <new@test.com>\r\nSubject: v2\r\n\r\nBody");
    const flags = ["\\Draft", "\\Seen"];

    beforeEach(() => {
      for (const mock of [mockExec, mockAppend, mockMessageDelete, mockSearch]) mock.mockReset();
      mockMailbox.path = undefined;
      mockMailbox.permanentFlags = undefined;
      mockCapabilities.set("UIDPLUS", true);
      // By default every search comes back empty: the old UID is gone, and no
      // Message-ID lookup is needed or answered.
      mockSearch.mockResolvedValue([]);
    });

    it("uses UID REPLACE when the server advertises REPLACE, and reads APPENDUID", async () => {
      mockCapabilities.set("REPLACE", true);
      mockExec.mockResolvedValueOnce({
        response: {
          attributes: [
            { section: [{ value: "APPENDUID" }, { value: "1700000000" }, { value: "58" }] },
          ],
        },
        next: vi.fn(),
      });

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result).toEqual({ uid: 58, previousRemoved: true, atomic: true });
      expect(mockExec).toHaveBeenCalledWith(
        "UID REPLACE",
        [
          { type: "SEQUENCE", value: "41" },
          { type: "ATOM", value: "Drafts" },
          [
            { type: "ATOM", value: "\\Draft" },
            { type: "ATOM", value: "\\Seen" },
          ],
          { type: "LITERAL", value: raw },
        ],
        { untagged: { OK: expect.any(Function) } },
      );
      expect(mockAppend).not.toHaveBeenCalled();
      expect(mockMessageDelete).not.toHaveBeenCalled();
    });

    it("reads APPENDUID from the untagged OK, where RFC 8508 puts it", async () => {
      mockCapabilities.set("REPLACE", true);
      mockExec.mockImplementationOnce(async (_command, _attributes, options: any) => {
        // * OK [APPENDUID 1700000000 70] Replacement Message ready
        await options.untagged.OK({
          attributes: [
            { section: [{ value: "APPENDUID" }, { value: "1700000000" }, { value: "70" }] },
          ],
        });
        return {
          response: { attributes: [{ type: "TEXT", value: "Replace completed" }] },
          next: vi.fn(),
        };
      });

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result.uid).toBe(70);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it("sends REPLACE to the folder as selected, and only flags it can store", async () => {
      mockCapabilities.set("REPLACE", true);
      mockMailbox.path = "INBOX.Drafts";
      mockMailbox.permanentFlags = new Set(["\\Draft", "\\Seen", "\\Deleted"]);
      mockExec.mockResolvedValueOnce({ response: { attributes: [] }, next: vi.fn() });
      mockSearch.mockResolvedValueOnce([71]);

      await service.replaceDraft("Drafts", 41, raw, ["\\Draft", "$Label1"], "<new@test.com>");

      const [, attributes] = mockExec.mock.calls[0];
      expect(attributes[1]).toEqual({ type: "ATOM", value: "INBOX.Drafts" });
      expect(attributes[2]).toEqual([{ type: "ATOM", value: "\\Draft" }]);
    });

    it("finds the new UID by Message-ID when REPLACE reports no APPENDUID", async () => {
      mockCapabilities.set("REPLACE", true);
      mockExec.mockResolvedValueOnce({ response: { attributes: [] }, next: vi.fn() });
      mockSearch.mockResolvedValueOnce([59]);

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result.uid).toBe(59);
      expect(mockSearch).toHaveBeenCalledWith(
        { header: { "message-id": "<new@test.com>" } },
        { uid: true },
      );
    });

    it("leaves the old draft in place when the server refuses the REPLACE", async () => {
      mockCapabilities.set("REPLACE", true);
      mockExec.mockRejectedValueOnce(
        Object.assign(new Error("Command failed"), { responseText: "Over quota" }),
      );

      await expect(
        service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>"),
      ).rejects.toThrow();
      expect(mockAppend).not.toHaveBeenCalled();
      expect(mockMessageDelete).not.toHaveBeenCalled();
    });

    it("does not send REPLACE for a folder name that would need encoding", async () => {
      mockCapabilities.set("REPLACE", true);
      mockAppend.mockResolvedValueOnce({ destination: "Brouillons é", uid: 60 });
      mockMessageDelete.mockResolvedValueOnce(true);

      const result = await service.replaceDraft("Brouillons é", 41, raw, flags, "<new@test.com>");

      expect(mockExec).not.toHaveBeenCalled();
      expect(result).toEqual({ uid: 60, previousRemoved: true, atomic: false });
    });

    it("without REPLACE, appends first and then expunges the old UID", async () => {
      const order: string[] = [];
      mockAppend.mockImplementationOnce(async () => {
        order.push("append");
        return { destination: "Drafts", uid: 61 };
      });
      mockMessageDelete.mockImplementationOnce(async () => {
        order.push("delete");
        return true;
      });

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(order).toEqual(["append", "delete"]);
      expect(mockAppend).toHaveBeenCalledWith("Drafts", raw, flags);
      expect(mockMessageDelete).toHaveBeenCalledWith("41", { uid: true });
      expect(result).toEqual({ uid: 61, previousRemoved: true, atomic: false });
    });

    it("without APPENDUID, finds the new UID by Message-ID, ignoring the old one", async () => {
      mockAppend.mockResolvedValueOnce({ destination: "Drafts" });
      mockMessageDelete.mockResolvedValueOnce(true);
      mockSearch.mockImplementation(async (query: { uid?: string; header?: unknown }) =>
        query.header ? [41, 62] : [],
      );

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result.uid).toBe(62);
    });

    it("reports a null UID rather than guessing when nothing identifies the new copy", async () => {
      mockAppend.mockResolvedValueOnce({ destination: "Drafts" });
      mockMessageDelete.mockResolvedValueOnce(true);
      mockSearch.mockResolvedValue([]);

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result).toEqual({ uid: null, previousRemoved: true, atomic: false });
    });

    it("never touches the old draft when the APPEND fails", async () => {
      mockAppend.mockRejectedValueOnce(
        Object.assign(new Error("Command failed"), { responseText: "Mailbox is full" }),
      );

      await expect(
        service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>"),
      ).rejects.toThrow();
      expect(mockMessageDelete).not.toHaveBeenCalled();
    });

    it("throws when imapflow resolves the APPEND to nothing", async () => {
      mockAppend.mockResolvedValueOnce(undefined);

      await expect(
        service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>"),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
      expect(mockMessageDelete).not.toHaveBeenCalled();
    });

    it("reports the old draft as still there when the expunge did not take", async () => {
      // imapflow's EXPUNGE resolves true even when the \Deleted STORE before it
      // was refused, so the old UID is looked for rather than trusted gone.
      mockAppend.mockResolvedValueOnce({ destination: "Drafts", uid: 63 });
      mockMessageDelete.mockResolvedValueOnce(true);
      mockSearch.mockImplementation(async (query: { uid?: string }) => (query.uid ? [41] : []));

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(mockSearch).toHaveBeenCalledWith({ uid: "41" }, { uid: true });
      expect(result).toEqual({ uid: 63, previousRemoved: false, atomic: false });
    });

    it("without UIDPLUS, leaves the old draft rather than purge other \\Deleted mail", async () => {
      // A plain EXPUNGE removes every \Deleted message in the folder, not
      // just the old draft.
      mockCapabilities.delete("UIDPLUS");
      mockAppend.mockResolvedValueOnce({ destination: "Drafts", uid: 65 });
      mockSearch.mockImplementation(async (query: { deleted?: boolean }) =>
        query.deleted ? [12, 13] : [],
      );

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(mockSearch).toHaveBeenCalledWith({ deleted: true }, { uid: true });
      expect(mockMessageDelete).not.toHaveBeenCalled();
      expect(result).toEqual({ uid: 65, previousRemoved: false, atomic: false });
    });

    it("without UIDPLUS, expunges when nothing else in the folder is \\Deleted", async () => {
      mockCapabilities.delete("UIDPLUS");
      mockAppend.mockResolvedValueOnce({ destination: "Drafts", uid: 66 });
      mockMessageDelete.mockResolvedValueOnce(true);

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(mockMessageDelete).toHaveBeenCalledWith("41", { uid: true });
      expect(result.previousRemoved).toBe(true);
    });

    it("does not report a saved draft as unsaved when the UID lookup throws", async () => {
      mockAppend.mockResolvedValueOnce({ destination: "Drafts" });
      mockMessageDelete.mockResolvedValueOnce(true);
      mockSearch.mockImplementation(async (query: { header?: unknown }) => {
        if (query.header) throw new Error("Connection not available");
        return [];
      });

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result.uid).toBeNull();
    });

    it("keeps the new copy and reports the old one when the delete throws", async () => {
      mockAppend.mockResolvedValueOnce({ destination: "Drafts", uid: 64 });
      mockMessageDelete.mockRejectedValueOnce(new Error("Connection not available"));

      const result = await service.replaceDraft("Drafts", 41, raw, flags, "<new@test.com>");

      expect(result).toEqual({ uid: 64, previousRemoved: false, atomic: false });
    });
  });

  describe("timezone formatting", () => {
    const originalTz = process.env.TZ;

    beforeAll(() => {
      process.env.TZ = "America/Chicago";
    });

    afterAll(() => {
      if (originalTz !== undefined) {
        process.env.TZ = originalTz;
      } else {
        delete process.env.TZ;
      }
    });

    it("formats searchEmails dates in user timezone", async () => {
      mockSearch.mockResolvedValueOnce([101]);

      const messages = [
        {
          uid: 101,
          envelope: {
            messageId: "<msg-tz@test.com>",
            subject: "TZ Test",
            from: [{ address: "a@test.com", name: "A" }],
            to: [{ address: "b@test.com", name: "B" }],
            date: new Date("2026-03-04T18:00:00Z"),
          },
          flags: new Set([]),
          bodyStructure: { type: "text/plain" },
        },
      ];
      mockFetch.mockReturnValueOnce(
        (async function* () {
          for (const msg of messages) yield msg;
        })(),
      );

      const results = await service.searchEmails("INBOX", {}, { limit: 10 });
      expect(results[0].date).toBe("2026-03-04T12:00:00-06:00");
    });

    it("formats fetchEmail dates in user timezone", async () => {
      mockFetchOne.mockResolvedValueOnce({
        source: Buffer.from("raw email source"),
      });

      const results = await service.fetchEmail("INBOX", 1);
      // Default mock has date: new Date("2026-03-04T12:00:00Z")
      // America/Chicago in March (CST) = UTC-6
      expect(results.date).toBe("2026-03-04T06:00:00-06:00");
    });
  });

  describe("getSpecialUseFolder", () => {
    it("finds Sent folder by special-use flag", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox", delimiter: "/" },
        { path: "Sent Messages", specialUse: "\\Sent", delimiter: "/" },
        { path: "Trash", specialUse: "\\Trash", delimiter: "/" },
      ]);

      const folder = await service.getSpecialUseFolder("\\Sent");
      expect(folder).toBe("Sent Messages");
    });

    it("finds Drafts folder by special-use flag", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox", delimiter: "/" },
        { path: "Drafts", specialUse: "\\Drafts", delimiter: "/" },
      ]);

      const folder = await service.getSpecialUseFolder("\\Drafts");
      expect(folder).toBe("Drafts");
    });

    it("falls back to common names when no special-use flag for Sent", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", specialUse: "\\Inbox", delimiter: "/" },
        { path: "Sent", delimiter: "/" },
        { path: "Trash", delimiter: "/" },
      ]);

      const folder = await service.getSpecialUseFolder("\\Sent");
      expect(folder).toBe("Sent");
    });

    it("falls back to 'Sent Items' when 'Sent' not found", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", delimiter: "/" },
        { path: "Sent Items", delimiter: "/" },
      ]);

      const folder = await service.getSpecialUseFolder("\\Sent");
      expect(folder).toBe("Sent Items");
    });

    it("falls back to 'INBOX.Drafts' for Drafts", async () => {
      mockList.mockResolvedValueOnce([
        { path: "INBOX", delimiter: "." },
        { path: "INBOX.Drafts", delimiter: "." },
      ]);

      const folder = await service.getSpecialUseFolder("\\Drafts");
      expect(folder).toBe("INBOX.Drafts");
    });

    it("throws FOLDER_NOT_FOUND when no match", async () => {
      mockList.mockResolvedValueOnce([{ path: "INBOX", delimiter: "/" }]);

      await expect(service.getSpecialUseFolder("\\Sent")).rejects.toThrow("FOLDER_NOT_FOUND");
    });
  });
});

describe("IMAP failures name the condition (misclassified errors, #150 follow-up)", () => {
  let service: ImapService;
  const commandFailed = (fields: Record<string, unknown>) =>
    Object.assign(new Error("Command failed"), { responseStatus: "NO", ...fields });

  beforeEach(() => {
    vi.clearAllMocks();
    mockCapabilities.clear();
    mockCapabilities.set("MOVE", true);
    mockMessageMove.mockResolvedValue({ path: "INBOX", destination: "Archive" });
    mockMessageFlagsAdd.mockResolvedValue(true);
    mockStatus.mockResolvedValue({ path: "Archive", messages: 0 });
    service = new ImapService(testConfig);
  });
  afterAll(() => mockCapabilities.clear());

  it("misclassified: a folder SELECT can't open is FOLDER_NOT_FOUND, naming it and the server's text", async () => {
    mockGetMailboxLock.mockRejectedValueOnce(
      commandFailed({
        mailboxMissing: true,
        responseText: "Mailbox doesn't exist: Nope",
        serverResponseCode: "NONEXISTENT",
      }),
    );
    const err = await service.searchEmails("Nope").catch((e) => e);
    expect(err.code).toBe("FOLDER_NOT_FOUND");
    expect(err.isRetryable).toBe(false);
    expect(err.message).toContain("Folder not found: Nope");
    expect(err.message).toContain("Mailbox doesn't exist: Nope");
    // A refusal leaves the connection usable, so it is kept.
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it("misclassified: STATUS on a missing folder is FOLDER_NOT_FOUND", async () => {
    mockStatus.mockRejectedValueOnce(
      Object.assign(new Error("Mailbox doesn't exist: Nope"), { code: "NotFound" }),
    );
    await expect(service.getFolderStatus("Nope")).rejects.toMatchObject({
      code: "FOLDER_NOT_FOUND",
    });
  });

  it("STATUS refused on a folder that exists fails instead of reporting zeros", async () => {
    mockStatus.mockResolvedValueOnce(false);
    await expect(service.getFolderStatus("Parent")).rejects.toMatchObject({
      code: "OPERATION_FAILED",
    });
  });

  it.each([
    ["Cyrus", "Mailbox does not exist"],
    ["Courier", "Mailbox does not exist, or must be subscribed to."],
    ["Exchange", "Folder not found"],
  ])("recognises %s's missing-mailbox text when no response code is sent", async (_, text) => {
    mockGetMailboxLock.mockRejectedValueOnce(commandFailed({ responseText: text }));
    await expect(service.fetchEmail("Nope", 1)).rejects.toMatchObject({ code: "FOLDER_NOT_FOUND" });
  });

  it("Gmail's missing-mailbox reply is FOLDER_NOT_FOUND, not AUTH_FAILED", async () => {
    mockGetMailboxLock.mockRejectedValueOnce(
      commandFailed({
        responseText: "Unknown Mailbox: Nope (now in authenticated state) (Failure)",
        serverResponseCode: "NONEXISTENT",
      }),
    );
    await expect(service.fetchEmail("Nope", 1)).rejects.toMatchObject({ code: "FOLDER_NOT_FOUND" });
  });

  it("a NO that merely mentions 'nonexistent' is not FOLDER_NOT_FOUND", async () => {
    mockGetMailboxLock.mockRejectedValueOnce(
      commandFailed({ responseText: "Some messages nonexistent" }),
    );
    await expect(service.fetchEmail("INBOX", 1)).rejects.toMatchObject({
      code: "OPERATION_FAILED",
    });
  });

  it("a refused LOGIN is AUTH_FAILED even when its text reads like a missing mailbox", async () => {
    mockGetMailboxLock.mockRejectedValueOnce(
      commandFailed({ authenticationFailed: true, responseText: "Unknown mailbox user" }),
    );
    await expect(service.fetchEmail("INBOX", 1)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("another refusal is OPERATION_FAILED with the server's text, not a bare 'Command failed'", async () => {
    mockGetMailboxLock.mockRejectedValueOnce(
      commandFailed({ responseText: "Permission denied", serverResponseCode: "NOPERM" }),
    );
    const err = await service.fetchEmail("Shared", 1).catch((e) => e);
    expect(err.code).toBe("OPERATION_FAILED");
    expect(err.message).toContain("Permission denied");
  });

  it("renaming a folder that does not exist is FOLDER_NOT_FOUND", async () => {
    mockMailboxRename.mockRejectedValueOnce(
      commandFailed({
        responseText: "Mailbox doesn't exist: Old",
        serverResponseCode: "NONEXISTENT",
      }),
    );
    await expect(service.renameFolder("Old", "New")).rejects.toMatchObject({
      code: "FOLDER_NOT_FOUND",
    });
  });

  it("misclassified: a refused MOVE to a missing folder fails with FOLDER_NOT_FOUND instead of succeeding", async () => {
    mockMessageMove.mockResolvedValueOnce(false);
    mockStatus.mockRejectedValueOnce(
      Object.assign(new Error("Mailbox doesn't exist: Arhcive"), { code: "NotFound" }),
    );
    await expect(service.moveEmails("INBOX", [1], "Arhcive")).rejects.toMatchObject({
      code: "FOLDER_NOT_FOUND",
    });
  });

  it("a refused MOVE to a folder that exists is OPERATION_FAILED", async () => {
    mockMessageMove.mockResolvedValueOnce(false);
    await expect(service.moveEmails("INBOX", [1], "Archive")).rejects.toMatchObject({
      code: "OPERATION_FAILED",
    });
  });

  it.each([
    ["a missing destination", { code: "NotFound" }],
    ["a full quota", null],
  ])("without the MOVE extension, %s never deletes the originals", async (_, statusError) => {
    mockCapabilities.delete("MOVE");
    mockMessageCopy.mockResolvedValueOnce(false);
    if (statusError) {
      mockStatus.mockRejectedValueOnce(
        Object.assign(new Error("Mailbox doesn't exist: Arhcive"), statusError),
      );
    }
    await expect(service.moveEmails("INBOX", [1], "Arhcive")).rejects.toMatchObject({
      code: statusError ? "FOLDER_NOT_FOUND" : "OPERATION_FAILED",
    });
    // imapflow's own fallback deletes even when its COPY was refused.
    expect(mockMessageMove).not.toHaveBeenCalled();
    expect(mockMessageDelete).not.toHaveBeenCalled();
  });

  it("without the MOVE extension, a successful copy is followed by the delete", async () => {
    mockCapabilities.delete("MOVE");
    mockMessageCopy.mockResolvedValueOnce({ path: "INBOX", destination: "Archive" });
    await service.moveEmails("INBOX", [1, 2], "Archive");
    expect(mockMessageDelete).toHaveBeenCalledWith("1,2", { uid: true });
    expect(mockMessageMove).not.toHaveBeenCalled();
  });

  it("a refused copy to a missing folder is FOLDER_NOT_FOUND", async () => {
    mockMessageCopy.mockResolvedValueOnce(false);
    mockStatus.mockRejectedValueOnce(
      Object.assign(new Error("Mailbox doesn't exist: Nope"), { code: "NotFound" }),
    );
    await expect(service.copyEmails("INBOX", [1], "Nope")).rejects.toMatchObject({
      code: "FOLDER_NOT_FOUND",
    });
  });

  it("a refused flag change fails instead of reporting success", async () => {
    mockMessageFlagsAdd.mockResolvedValueOnce(false);
    await expect(service.markEmails("INBOX", [1], ["\\Seen"], "add")).rejects.toMatchObject({
      code: "OPERATION_FAILED",
    });
  });
});
