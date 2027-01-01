import { davFetch } from "@miguelarios/pim-core";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardDavService } from "../services/CardDavService.js";
import { addressBookListSchema } from "../tools/addressBookSchemas.js";

// Mock tsdav
vi.mock("tsdav", () => {
  const mockClient = {
    login: vi.fn().mockResolvedValue(undefined),
    fetchAddressBooks: vi.fn().mockResolvedValue([
      {
        displayName: "Contacts",
        url: "/dav/addressbooks/users/miguel/contacts/",
        ctag: "abc123",
      },
      {
        displayName: "Work",
        url: "/dav/addressbooks/users/miguel/work/",
        ctag: "def456",
      },
    ]),
    fetchVCards: vi.fn().mockResolvedValue([]),
    // Rejected by default, so the rest of this file exercises the whole-book
    // fallback that every search and lookup has to keep working. The
    // "server-side search" block overrides it per test.
    addressBookQuery: vi
      .fn()
      .mockRejectedValue(new Error("Collection query failed: 403 Forbidden. ")),
    createVCard: vi.fn().mockResolvedValue({ ok: true }),
    updateVCard: vi.fn().mockResolvedValue({ ok: true }),
    deleteVCard: vi.fn().mockResolvedValue({ ok: true }),
    account: { homeUrl: "/dav/addressbooks/users/miguel/", rootUrl: "/dav/" },
    davRequest: vi.fn().mockResolvedValue([{ ok: true, status: 201, statusText: "Created" }]),
    deleteObject: vi.fn().mockResolvedValue({ ok: true, status: 204, statusText: "No Content" }),
    propfind: vi.fn().mockResolvedValue([]),
  };
  return {
    DAVClient: vi.fn().mockImplementation(() => mockClient),
    __mockClient: mockClient,
  };
});

/** For tests that inject a client with only fetchVCards: whole-book reads, no server query. */
const WHOLE_BOOK = { serverSearch: false };

describe("CardDavService", () => {
  let service: CardDavService;

  beforeEach(() => {
    service = new CardDavService({
      url: "https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/",
      username: "miguel",
      password: "secret",
    });
  });

  // Some tests stub fetch for the service's own MOVE requests. tsdav 2.5
  // looks fetch up at call time, so a stub left in place would reach it too.
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("connect", () => {
    it("creates a DAVClient and calls login", async () => {
      await service.connect();
      const { DAVClient } = await import("tsdav");
      expect(DAVClient).toHaveBeenCalledWith({
        serverUrl: "https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/",
        credentials: { username: "miguel", password: "secret" },
        authMethod: "Basic",
        defaultAccountType: "carddav",
        fetch: davFetch,
      });
    });
  });

  describe("listAddressBooks", () => {
    it("returns address books after connecting", async () => {
      await service.connect();
      const books = await service.listAddressBooks();
      expect(books).toHaveLength(2);
      expect(books[0].displayName).toBe("Contacts");
      expect(books[1].displayName).toBe("Work");
    });

    it("auto-connects if not connected", async () => {
      const books = await service.listAddressBooks();
      expect(books).toHaveLength(2);
    });
  });

  describe("listAddressBooks metadata and counts", () => {
    it("surfaces description and syncToken when tsdav supplies them", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchAddressBooks.mockResolvedValueOnce([
        {
          displayName: "Contacts",
          url: "/dav/a/contacts/",
          ctag: "c1",
          description: "Team contacts",
          syncToken: "sync-9",
        },
      ]);
      const [book] = await service.listAddressBooks();
      expect(book.description).toBe("Team contacts");
      expect(book.syncToken).toBe("sync-9");
    });

    it("coerces a numeric ctag to a string (#93)", async () => {
      // Nextcloud answers <getctag>1305</getctag>, which tsdav parses as a number.
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchAddressBooks.mockResolvedValueOnce([
        { displayName: "Contacts", url: "/dav/a/contacts/", ctag: 1305 },
        { displayName: "PIM-Test", url: "/dav/a/pim-test/", ctag: 0 },
        { displayName: "No ctag", url: "/dav/a/none/" },
        { displayName: "Empty", url: "/dav/empty/", ctag: {} },
      ]);
      const books = await service.listAddressBooks();
      expect(books.map((b) => b.ctag)).toEqual(["1305", "0", undefined, undefined]);
      expect(books[2]).not.toHaveProperty("ctag");
      expect(books[3]).not.toHaveProperty("ctag");
      expect(() =>
        v.parse(addressBookListSchema, { addressBooks: books, count: books.length }),
      ).not.toThrow();
    });

    it("does not issue count PROPFINDs unless asked", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.propfind.mockClear();
      const books = await service.listAddressBooks();
      expect(books[0].contactCount).toBeUndefined();
      expect(__mockClient.propfind).not.toHaveBeenCalled();
    });

    it("counts contacts per book with one depth-1 getetag PROPFIND each", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.propfind.mockClear();
      __mockClient.propfind.mockResolvedValue([
        { href: "/dav/addressbooks/users/miguel/contacts/" },
        { href: "/dav/addressbooks/users/miguel/contacts/a.vcf" },
        { href: "/dav/addressbooks/users/miguel/contacts/b.vcf" },
      ]);
      const books = await service.listAddressBooks({ includeCounts: true });
      expect(books[0].contactCount).toBe(2);
      expect(__mockClient.propfind).toHaveBeenCalledTimes(2);
      const call = __mockClient.propfind.mock.calls[0][0];
      expect(call.depth).toBe("1");
      expect(Object.keys(call.props)).toEqual(["d:getetag"]);
    });

    it("leaves contactCount undefined for a book whose count PROPFIND rejects", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.propfind.mockClear();
      __mockClient.propfind.mockRejectedValue(new Error("boom"));
      const books = await service.listAddressBooks({ includeCounts: true });
      expect(books).toHaveLength(2);
      expect(books[0].contactCount).toBeUndefined();
    });
  });

  describe("explicit slug collisions and reference trimming", () => {
    it("fails rather than silently suffixing an explicit slug that is taken", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockClear();
      // "work" is the existing Work book's slug.
      await expect(
        service.createAddressBook({ displayName: "Something Else", slug: "work" }),
      ).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("work"),
      });
      expect(__mockClient.davRequest).not.toHaveBeenCalled();
    });

    it("trims a name reference before matching", async () => {
      await expect(service.findAddressBook("  Work  ")).resolves.toBe(
        "/dav/addressbooks/users/miguel/work/",
      );
    });

    it("says the parent is missing when create gets a 404", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([{ ok: false, status: 404 }]);
      await expect(service.createAddressBook({ displayName: "Team" })).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringMatching(/parent|home/i),
      });
    });
  });

  describe("findAddressBookEntry", () => {
    it("returns the whole entry for a name", async () => {
      await expect(service.findAddressBookEntry("Work")).resolves.toMatchObject({
        displayName: "Work",
        url: "/dav/addressbooks/users/miguel/work/",
      });
    });

    it("recovers the display name for a URL the account lists", async () => {
      await expect(
        service.findAddressBookEntry("/dav/addressbooks/users/miguel/work/"),
      ).resolves.toMatchObject({ displayName: "Work" });
    });

    it("leaves displayName empty for a URL the account does not list", async () => {
      await expect(service.findAddressBookEntry("/dav/elsewhere/book/")).resolves.toEqual({
        displayName: "",
        url: "/dav/elsewhere/book/",
      });
    });

    it("fails the same way as findAddressBook on an unknown name", async () => {
      await expect(service.findAddressBookEntry("Nope")).rejects.toMatchObject({
        code: "ADDRESSBOOK_NOT_FOUND",
      });
    });
  });

  describe("response judging with nothing to judge", () => {
    it("fails rather than succeeding when davRequest yields no response", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([]);
      await expect(service.createAddressBook({ displayName: "Team" })).rejects.toMatchObject({
        code: "OPERATION_FAILED",
      });
    });

    it("fails rather than succeeding when a delete response carries no status", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.deleteObject.mockResolvedValueOnce({});
      await expect(service.deleteAddressBook("/dav/a/work/")).rejects.toMatchObject({
        code: "OPERATION_FAILED",
      });
    });
  });

  describe("a 207 that cannot be unpacked", () => {
    it.each([
      ["no raw at all", { ok: true, status: 207, statusText: "Multi-Status" }],
      [
        "a propstat with no status",
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { prop: {} } } } },
        },
      ],
      [
        "a status string in an unexpected shape",
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { status: 403 } } } },
        },
      ],
    ])("fails rather than passing a 207 with %s as success", async (_label, response) => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([response]);
      await expect(
        service.renameAddressBook("/dav/a/work/", { displayName: "X" }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
    });

    it("still accepts a 207 whose propstat statuses are all 2xx", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { status: "HTTP/1.1 200 OK" } } } },
        },
      ]);
      await expect(
        service.renameAddressBook("/dav/a/work/", { displayName: "X" }),
      ).resolves.toBeUndefined();
    });
  });

  describe("createAddressBook", () => {
    it("issues an extended MKCOL with namespaces on the root element", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const result = await service.createAddressBook({ displayName: "Work Contacts" });

      expect(result.url).toBe("/dav/addressbooks/users/miguel/work-contacts/");
      expect(result.displayName).toBe("Work Contacts");
      expect(__mockClient.davRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/dav/addressbooks/users/miguel/work-contacts/",
          init: expect.objectContaining({
            method: "MKCOL",
            body: {
              "d:mkcol": {
                _attributes: {
                  "xmlns:d": "DAV:",
                  "xmlns:card": "urn:ietf:params:xml:ns:carddav",
                },
                "d:set": {
                  "d:prop": {
                    "d:resourcetype": { "d:collection": {}, "card:addressbook": {} },
                    "d:displayname": "Work Contacts",
                  },
                },
              },
            },
          }),
        }),
      );
    });

    it("adds addressbook-description when a description is given", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      await service.createAddressBook({ displayName: "Team", description: "Shared team book" });
      const body = __mockClient.davRequest.mock.calls.at(-1)[0].init.body;
      expect(body["d:mkcol"]["d:set"]["d:prop"]["card:addressbook-description"]).toBe(
        "Shared team book",
      );
    });

    it("uses an explicit slug as given", async () => {
      const result = await service.createAddressBook({ displayName: "Team", slug: "team-x" });
      expect(result.url).toBe("/dav/addressbooks/users/miguel/team-x/");
    });

    it.each([["Bad Slug"], ["../escape"], ["-leading"]])(
      "rejects the invalid slug %s before any request",
      async (slug) => {
        const { __mockClient } = (await import("tsdav")) as any;
        __mockClient.davRequest.mockClear();
        await expect(
          service.createAddressBook({ displayName: "Team", slug }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
        expect(__mockClient.davRequest).not.toHaveBeenCalled();
      },
    );

    it.each([[""], ["   "]])(
      "refuses the unusable display name %j before any request",
      async (displayName) => {
        const { __mockClient } = (await import("tsdav")) as any;
        __mockClient.davRequest.mockClear();
        await expect(service.createAddressBook({ displayName })).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
        });
        expect(__mockClient.davRequest).not.toHaveBeenCalled();
      },
    );

    it("falls back to a generated slug when the name slugifies to nothing", async () => {
      const result = await service.createAddressBook({ displayName: "!!!" });
      expect(result.url).toMatch(/\/addressbook-[0-9a-f]{8}\/$/);
    });

    it("refuses a display name that already exists, case-insensitively, without a request", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockClear();
      await expect(service.createAddressBook({ displayName: "work" })).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("/dav/addressbooks/users/miguel/work/"),
      });
      expect(__mockClient.davRequest).not.toHaveBeenCalled();
    });

    it("suffixes the slug when a differently named book slugifies to it", async () => {
      // "Work!" slugifies to "work", colliding with the existing Work book's URL.
      const result = await service.createAddressBook({ displayName: "Work!" });
      expect(result.url).toBe("/dav/addressbooks/users/miguel/work-2/");
    });

    it("maps 405 to a collection-already-exists failure", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([
        { ok: true, status: 405, statusText: "Method Not Allowed" },
      ]);
      await expect(service.createAddressBook({ displayName: "Team" })).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("already exists"),
      });
    });

    it.each([[403], [501]])("maps %s to a provider-limitation failure", async (status) => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([{ ok: true, status, statusText: "Nope" }]);
      await expect(service.createAddressBook({ displayName: "Team" })).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("does not allow creating address books"),
      });
    });
  });

  describe("XML metacharacters in user-supplied values", () => {
    /**
     * The MKCOL and PROPPATCH bodies are hand-built and carry caller-supplied
     * text, so escaping is tsdav's serializer's job. This drives the real
     * serializer over the exact body we hand `davRequest` and round-trips it,
     * which is the property that matters: a name with `&` or `<` reaches the
     * server as text rather than breaking the document.
     */
    const roundTrip = async (body: unknown) => {
      const convert = await import("xml-js");
      const xml = convert.js2xml(
        { _declaration: { _attributes: { version: "1.0" } }, ...(body as object) },
        { compact: true, spaces: 2 },
      );
      return { xml, parsed: convert.xml2js(xml, { compact: true }) as any };
    };

    it("escapes a display name containing & and <> through MKCOL", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const name = 'Ben & Jerry <Work> "x"';
      await service.createAddressBook({ displayName: name, description: "a & b" });

      const { xml, parsed } = await roundTrip(
        __mockClient.davRequest.mock.calls.at(-1)[0].init.body,
      );
      expect(xml).toContain("&amp;");
      expect(xml).not.toMatch(/<d:displayname>[^<]*<Work>/);
      const prop = parsed["d:mkcol"]["d:set"]["d:prop"];
      expect(prop["d:displayname"]._text).toBe(name);
      expect(prop["card:addressbook-description"]._text).toBe("a & b");
    });

    it("escapes a new name containing & and <> through PROPPATCH", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { status: "HTTP/1.1 200 OK" } } } },
        },
      ]);
      const name = "R&D <team>";
      await service.renameAddressBook("/dav/a/work/", { displayName: name });

      const { xml, parsed } = await roundTrip(
        __mockClient.davRequest.mock.calls.at(-1)[0].init.body,
      );
      expect(xml).toContain("&amp;");
      expect(parsed["d:propertyupdate"]["d:set"]["d:prop"]["d:displayname"]._text).toBe(name);
    });
  });

  describe("renameAddressBook", () => {
    it("refuses a display name another book already has, case-insensitively, without a request", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockClear();
      await expect(
        service.renameAddressBook("/dav/addressbooks/users/miguel/work/", {
          displayName: "contacts",
        }),
      ).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("/dav/addressbooks/users/miguel/contacts/"),
      });
      expect(__mockClient.davRequest).not.toHaveBeenCalled();
    });

    it("lets a book keep its own name in a different case", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { status: "HTTP/1.1 200 OK" } } } },
        },
      ]);
      await service.renameAddressBook(
        "https://cloud.example.com/dav/addressbooks/users/miguel/work/",
        {
          displayName: "WORK",
        },
      );
      expect(__mockClient.davRequest).toHaveBeenCalledWith(
        expect.objectContaining({ init: expect.objectContaining({ method: "PROPPATCH" }) }),
      );
    });

    it("refuses an empty display name before any request", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockClear();
      await expect(
        service.renameAddressBook("/dav/a/work/", { displayName: "  " }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(__mockClient.davRequest).not.toHaveBeenCalled();
    });

    it("issues a namespaced PROPPATCH setting displayname", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { status: "HTTP/1.1 200 OK" } } } },
        },
      ]);
      await service.renameAddressBook("/dav/a/work/", { displayName: "Clients" });
      expect(__mockClient.davRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/dav/a/work/",
          init: expect.objectContaining({
            method: "PROPPATCH",
            body: {
              "d:propertyupdate": {
                _attributes: {
                  "xmlns:d": "DAV:",
                  "xmlns:card": "urn:ietf:params:xml:ns:carddav",
                },
                "d:set": { "d:prop": { "d:displayname": "Clients" } },
              },
            },
          }),
        }),
      );
    });

    it("sets addressbook-description when given", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([
        {
          ok: true,
          status: 207,
          raw: { multistatus: { response: { propstat: { status: "HTTP/1.1 200 OK" } } } },
        },
      ]);
      await service.renameAddressBook("/dav/a/work/", { description: "Client book" });
      const body = __mockClient.davRequest.mock.calls.at(-1)[0].init.body;
      expect(body["d:propertyupdate"]["d:set"]["d:prop"]).toEqual({
        "card:addressbook-description": "Client book",
      });
    });

    it("rejects a call with nothing to change, without a request", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockClear();
      await expect(service.renameAddressBook("/dav/a/work/", {})).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
      expect(__mockClient.davRequest).not.toHaveBeenCalled();
    });

    it("fails on a 207 whose failure lives only in propstat, where ok is true and status is 207", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      // The shape tsdav actually produces: mapped status falls back to the
      // transport's 207, and the real status survives only under raw.
      __mockClient.davRequest.mockResolvedValueOnce([
        {
          ok: true,
          status: 207,
          statusText: "Multi-Status",
          raw: {
            multistatus: {
              response: { propstat: { status: "HTTP/1.1 403 Forbidden" } },
            },
          },
        },
      ]);
      await expect(
        service.renameAddressBook("/dav/a/work/", { displayName: "X" }),
      ).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("read-only"),
      });
    });

    it("maps 404 to ADDRESSBOOK_NOT_FOUND", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.davRequest.mockResolvedValueOnce([{ ok: false, status: 404 }]);
      await expect(
        service.renameAddressBook("/dav/a/gone/", { displayName: "X" }),
      ).rejects.toMatchObject({ code: "ADDRESSBOOK_NOT_FOUND" });
    });
  });

  describe("deleteAddressBook", () => {
    it("deletes the collection URL", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      await service.deleteAddressBook("/dav/a/work/");
      expect(__mockClient.deleteObject).toHaveBeenCalledWith({ url: "/dav/a/work/" });
    });

    it.each([[204], [200]])("accepts a %s response", async (status) => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.deleteObject.mockResolvedValueOnce({ ok: true, status });
      await expect(service.deleteAddressBook("/dav/a/work/")).resolves.toBeUndefined();
    });

    it("maps 404 to ADDRESSBOOK_NOT_FOUND", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.deleteObject.mockResolvedValueOnce({ ok: false, status: 404 });
      await expect(service.deleteAddressBook("/dav/a/gone/")).rejects.toMatchObject({
        code: "ADDRESSBOOK_NOT_FOUND",
      });
    });

    it("maps 403 to a read-only failure", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.deleteObject.mockResolvedValueOnce({ ok: false, status: 403 });
      await expect(service.deleteAddressBook("/dav/a/work/")).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        message: expect.stringContaining("read-only"),
      });
    });
  });

  describe("findAddressBook", () => {
    it("resolves a display name to its URL", async () => {
      await expect(service.findAddressBook("Work")).resolves.toBe(
        "/dav/addressbooks/users/miguel/work/",
      );
    });

    it("matches names case-insensitively", async () => {
      await expect(service.findAddressBook("work")).resolves.toBe(
        "/dav/addressbooks/users/miguel/work/",
      );
    });

    it("returns URLs verbatim without listing books", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      await service.connect();
      __mockClient.fetchAddressBooks.mockClear();
      await expect(service.findAddressBook("/dav/addressbooks/users/miguel/other/")).resolves.toBe(
        "/dav/addressbooks/users/miguel/other/",
      );
      await expect(service.findAddressBook("https://dav.example.com/books/a/")).resolves.toBe(
        "https://dav.example.com/books/a/",
      );
      expect(__mockClient.fetchAddressBooks).not.toHaveBeenCalled();
    });

    it("lists the known names when no book matches", async () => {
      await expect(service.findAddressBook("Personal")).rejects.toMatchObject({
        code: "ADDRESSBOOK_NOT_FOUND",
        message: expect.stringContaining("Contacts, Work"),
      });
    });

    it("lists the matching URLs when two books share the name", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchAddressBooks.mockResolvedValueOnce([
        { displayName: "Work", url: "/dav/a/work/", ctag: "1" },
        { displayName: "work", url: "/dav/b/work/", ctag: "2" },
      ]);
      await expect(service.findAddressBook("Work")).rejects.toMatchObject({
        code: "ADDRESSBOOK_NOT_FOUND",
        message: expect.stringMatching(/\/dav\/a\/work\/.*\/dav\/b\/work\//s),
      });
    });
  });

  describe("fetchBook", () => {
    it("returns each parsed contact with its card's URL, etag and data", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const data = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:Ada\r\nEND:VCARD";
      __mockClient.fetchVCards.mockResolvedValueOnce([
        { url: "/book/u1.vcf", etag: '"e1"', data },
        { url: "/book/empty.vcf", etag: '"e2"' },
      ]);
      const entries = await service.fetchBook("/book/");
      expect(entries).toHaveLength(1);
      expect(entries[0].contact).toMatchObject({ uid: "u1", fullName: "Ada" });
      expect(entries[0].located).toEqual({
        bookUrl: "/book/",
        url: "/book/u1.vcf",
        etag: '"e1"',
        data,
      });
    });
  });

  describe("fetchContacts", () => {
    it("fetches and parses vCards from an address book", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/john.vcf",
          etag: '"etag1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:uid-1\nFN:John Doe\nEMAIL:john@test.com\nEND:VCARD",
        },
      ]);

      await service.connect();
      const contacts = await service.fetchContacts("/dav/addressbooks/users/miguel/contacts/");
      expect(contacts).toHaveLength(1);
      expect(contacts[0].uid).toBe("uid-1");
      expect(contacts[0].fullName).toBe("John Doe");
      expect(contacts[0].emails).toEqual([{ value: "john@test.com" }]);
    });
  });

  describe("createContact", () => {
    it("creates a vCard on the server", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      await service.connect();
      await service.createContact("/dav/addressbooks/users/miguel/contacts/", {
        uid: "new-1",
        fullName: "New Person",
        emails: [{ value: "new@test.com" }],
        phones: [],
        addresses: [],
        urls: [],
        otherProperties: [],
      });

      expect(__mockClient.createVCard).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: "new-1.vcf",
        }),
      );
    });

    it("misclassified: a refused create is WRITE_FAILED with the HTTP status", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.createVCard.mockResolvedValueOnce({
        ok: false,
        status: 507,
        statusText: "Insufficient Storage",
      });
      await service.connect();
      await expect(
        service.createContact("/dav/addressbooks/users/miguel/contacts/", {
          uid: "new-2",
          fullName: "Alice Smith",
          emails: [],
          phones: [],
          addresses: [],
          urls: [],
          otherProperties: [],
        }),
      ).rejects.toMatchObject({
        code: "WRITE_FAILED",
        message: "Failed to create contact: 507 Insufficient Storage",
      });
    });
  });

  describe("updateContact", () => {
    it("updates an existing vCard with merge semantics", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/uid-1.vcf",
          etag: '"etag1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:uid-1\nFN:Old Name\nEND:VCARD",
        },
      ]);

      await service.connect();
      await service.updateContact("/dav/addressbooks/users/miguel/contacts/", "uid-1", {
        fullName: "New Name",
        emails: [{ value: "new@test.com" }],
      });

      expect(__mockClient.updateVCard).toHaveBeenCalledWith(
        expect.objectContaining({
          vCard: expect.objectContaining({
            url: "/dav/contacts/uid-1.vcf",
            etag: '"etag1"',
          }),
        }),
      );
    });
  });

  describe("updateContact round-trip preservation", () => {
    it("preserves photo, name parts, org units, and social profiles", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.updateVCard.mockClear();
      const CARD = [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "UID:rt-2",
        "FN:Alice Smith",
        "N:Smith;Alice;Beth;Dr.;Jr.",
        "ORG:Acme Corp;Engineering",
        "PHOTO;ENCODING=b;TYPE=JPEG:dGVzdA==",
        "X-SOCIALPROFILE;type=twitter:https://twitter.com/example_user",
        "END:VCARD",
      ].join("\r\n");
      __mockClient.fetchVCards.mockResolvedValueOnce([
        { url: "https://dav.example.com/c/rt-2.vcf", etag: '"e1"', data: CARD },
      ]);
      __mockClient.updateVCard.mockResolvedValueOnce({ ok: true });

      await service.connect();
      await service.updateContact("https://dav.example.com/c/", "rt-2", { title: "Engineer" });

      const sent = __mockClient.updateVCard.mock.calls[0][0].vCard.data as string;
      expect(sent).toContain("PHOTO;ENCODING=b;TYPE=JPEG:dGVzdA==");
      expect(sent).toContain("N:Smith;Alice;Beth;Dr.;Jr.");
      expect(sent).toContain("ORG:Acme Corp;Engineering");
      expect(sent).toContain("X-SOCIALPROFILE;type=twitter:https://twitter.com/example_user");
      expect(sent).toContain("TITLE:Engineer");
    });
  });

  describe("deleteContact", () => {
    it("deletes a vCard by UID", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/uid-1.vcf",
          etag: '"etag1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:uid-1\nFN:John Doe\nEND:VCARD",
        },
      ]);

      await service.connect();
      await service.deleteContact("/dav/addressbooks/users/miguel/contacts/", "uid-1");

      expect(__mockClient.deleteVCard).toHaveBeenCalledWith(
        expect.objectContaining({
          vCard: expect.objectContaining({
            url: "/dav/contacts/uid-1.vcf",
          }),
        }),
      );
    });

    it("throws ContactError when contact not found", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([]);

      await service.connect();
      await expect(
        service.deleteContact("/dav/addressbooks/users/miguel/contacts/", "nonexistent"),
      ).rejects.toThrow("not found");
    });
  });

  describe("searchContacts", () => {
    it("filters contacts by query matching name, email, phone, or org", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/1.vcf",
          etag: '"e1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:1\nFN:John Doe\nEMAIL:john@test.com\nORG:ACME\nEND:VCARD",
        },
        {
          url: "/dav/contacts/2.vcf",
          etag: '"e2"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:2\nFN:Jane Smith\nEMAIL:jane@other.com\nEND:VCARD",
        },
        {
          url: "/dav/contacts/3.vcf",
          etag: '"e3"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:3\nFN:Bob Acme\nEND:VCARD",
        },
      ]);

      await service.connect();
      const results = await service.searchContacts(
        "/dav/addressbooks/users/miguel/contacts/",
        "acme",
      );
      expect(results).toHaveLength(2);
      expect(results.map((c) => c.uid).sort()).toEqual(["1", "3"]);
    });
  });

  describe("server-side search", () => {
    const BOOK = "https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/contacts/";
    const card = (uid: string, fn: string, extra = "") =>
      `BEGIN:VCARD\nVERSION:3.0\nUID:${uid}\nFN:${fn}\n${extra}END:VCARD`;
    const hit = (href: string, data?: string) => ({
      href,
      props: { getetag: '"e"', ...(data !== undefined ? { addressData: { _cdata: data } } : {}) },
    });

    async function mockClient() {
      const { __mockClient } = (await import("tsdav")) as any;
      for (const fn of ["addressBookQuery", "fetchVCards", "updateVCard", "deleteVCard"]) {
        __mockClient[fn].mockClear();
      }
      return __mockClient;
    }

    it("asks the server for the longest token in every searched property, then applies the full rule", async () => {
      const client = await mockClient();
      // The server matched "lovelace" in three cards; only one also has "ada".
      client.addressBookQuery.mockResolvedValueOnce([
        hit("/dav/contacts/1.vcf", card("1", "Ada Lovelace")),
        hit("/dav/contacts/2.vcf", card("2", "Byron Lovelace")),
        hit(
          "/dav/contacts/3.vcf",
          card("3", "Anne", "ORG:Lovelace Ltd\nEMAIL:ada@lovelace.example\n"),
        ),
      ]);
      const results = await service.searchContacts(BOOK, "ada Lovelace");
      expect(results.map((c) => c.uid)).toEqual(["1", "3"]);
      expect(client.fetchVCards).not.toHaveBeenCalled();

      expect(client.addressBookQuery).toHaveBeenCalledTimes(1);
      const request = client.addressBookQuery.mock.calls[0][0];
      expect(request.url).toBe(BOOK);
      expect(request.depth).toBe("1");
      expect(Object.keys(request.props)).toEqual(["d:getetag", "card:address-data"]);
      expect(request.filters._attributes).toEqual({ test: "anyof" });
      const propFilters = request.filters["prop-filter"];
      expect(propFilters.map((f: any) => f._attributes.name)).toEqual([
        "FN",
        "N",
        "NICKNAME",
        "EMAIL",
        "TEL",
        "ORG",
        "TITLE",
        "ROLE",
        "CATEGORIES",
        "URL",
        "ADR",
      ]);
      for (const f of propFilters) {
        expect(f["text-match"]).toEqual({
          _attributes: { collation: "i;unicode-casemap", "match-type": "contains" },
          _text: "lovelace",
        });
      }
    });

    it("applies the detail level to server results", async () => {
      const client = await mockClient();
      client.addressBookQuery.mockResolvedValueOnce([
        hit("/dav/contacts/1.vcf", card("1", "Ada Lovelace", "X-CUSTOM:kept\n")),
      ]);
      const [full] = await service.searchContacts(BOOK, "ada", { detailLevel: "full" });
      expect(full.otherProperties).toEqual(["X-CUSTOM:kept"]);
      client.addressBookQuery.mockResolvedValueOnce([
        hit("/dav/contacts/1.vcf", card("1", "Ada Lovelace", "X-CUSTOM:kept\n")),
      ]);
      const [summary] = await service.searchContacts(BOOK, "ada");
      expect(summary.otherProperties).toEqual([]);
    });

    it("asks for the whole book, unfiltered, for an empty query", async () => {
      const client = await mockClient();
      client.addressBookQuery.mockResolvedValueOnce([hit("/dav/contacts/1.vcf", card("1", "Ada"))]);
      const results = await service.searchContacts(BOOK, "   ");
      expect(results.map((c) => c.uid)).toEqual(["1"]);
      expect(client.addressBookQuery.mock.calls[0][0]).not.toHaveProperty("filters");
      expect(client.fetchVCards).not.toHaveBeenCalled();
    });

    it("resolves relative hrefs against the server, and skips the collection's own entry", async () => {
      const client = await mockClient();
      client.addressBookQuery.mockResolvedValueOnce([
        hit("/remote.php/dav/addressbooks/users/miguel/contacts/"),
        hit("/remote.php/dav/addressbooks/users/miguel/contacts/1.vcf", card("1", "Ada")),
      ]);
      client.updateVCard.mockResolvedValueOnce({ ok: true });
      await service.updateContact(BOOK, "1", { nickname: "A" });
      expect(client.updateVCard).toHaveBeenCalledWith(
        expect.objectContaining({
          vCard: expect.objectContaining({
            url: "https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/contacts/1.vcf",
            etag: '"e"',
          }),
        }),
      );
      expect(client.fetchVCards).not.toHaveBeenCalled();
    });

    it("looks a UID up with an equals filter and rejects a case-only server match", async () => {
      const client = await mockClient();
      client.addressBookQuery.mockResolvedValueOnce([
        hit("/dav/contacts/x.vcf", card("ABC-1", "Someone Else")),
      ]);
      await expect(service.deleteContact(BOOK, "abc-1")).rejects.toMatchObject({
        code: "CONTACT_NOT_FOUND",
      });
      expect(client.addressBookQuery.mock.calls[0][0].filters).toEqual({
        "prop-filter": {
          _attributes: { name: "UID" },
          "text-match": {
            _attributes: { collation: "i;unicode-casemap", "match-type": "equals" },
            _text: "abc-1",
          },
        },
      });
      expect(client.deleteVCard).not.toHaveBeenCalled();
      expect(client.fetchVCards).not.toHaveBeenCalled();
    });

    it("locates a UID across books with one small query per book", async () => {
      const client = await mockClient();
      client.addressBookQuery
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([hit("/dav/work/1.vcf", card("1", "Ada"))]);
      const located = await service.locateContact("1", ["/dav/personal/", "/dav/work/"]);
      expect(located.bookUrl).toBe("/dav/work/");
      expect(located.url).toBe("https://cloud.example.com/dav/work/1.vcf");
      expect(client.addressBookQuery).toHaveBeenCalledTimes(2);
      expect(client.fetchVCards).not.toHaveBeenCalled();
    });

    it("falls back to the whole book when the server rejects the REPORT, and does not ask again", async () => {
      const client = await mockClient();
      // Once for partial cards and once for whole ones.
      for (let i = 0; i < 2; i++) {
        client.addressBookQuery.mockRejectedValueOnce(
          new Error("Collection query failed: 501 Not Implemented. "),
        );
      }
      client.fetchVCards.mockResolvedValue([
        { url: `${BOOK}1.vcf`, etag: '"e"', data: card("1", "Ada Lovelace") },
        { url: `${BOOK}2.vcf`, etag: '"e"', data: card("2", "Grace Hopper") },
      ]);
      expect((await service.searchContacts(BOOK, "grace")).map((c) => c.uid)).toEqual(["2"]);
      expect((await service.searchContacts(BOOK, "ada")).map((c) => c.uid)).toEqual(["1"]);
      expect(client.addressBookQuery).toHaveBeenCalledTimes(2);
      expect(client.fetchVCards).toHaveBeenCalledTimes(2);
      client.fetchVCards.mockResolvedValue([]);
    });

    it.each(["401 Unauthorized", "404 Not Found", "503 Service Unavailable"])(
      "keeps asking the server after a %s, which is not about the query",
      async (status) => {
        const client = await mockClient();
        client.addressBookQuery
          .mockRejectedValueOnce(new Error(`Collection query failed: ${status}. `))
          .mockResolvedValueOnce([hit("/dav/contacts/1.vcf", card("1", "Ada"))]);
        client.fetchVCards.mockRejectedValueOnce(new Error(`Collection query failed: ${status}. `));
        await expect(service.searchContacts(BOOK, "ada")).rejects.toThrow();
        expect((await service.searchContacts(BOOK, "ada")).map((c) => c.uid)).toEqual(["1"]);
        expect(client.addressBookQuery).toHaveBeenCalledTimes(2);
      },
    );

    it("falls back for a 207 that carries no card bodies, and asks again next time", async () => {
      const client = await mockClient();
      client.addressBookQuery
        .mockResolvedValueOnce([hit("/dav/contacts/1.vcf")])
        .mockResolvedValueOnce([hit("/dav/contacts/1.vcf", card("1", "Ada"))]);
      client.fetchVCards.mockResolvedValueOnce([
        { url: `${BOOK}1.vcf`, etag: '"e"', data: card("1", "Ada") },
      ]);
      expect((await service.searchContacts(BOOK, "ada")).map((c) => c.uid)).toEqual(["1"]);
      expect(client.fetchVCards).toHaveBeenCalledTimes(1);
      expect((await service.searchContacts(BOOK, "ada")).map((c) => c.uid)).toEqual(["1"]);
      expect(client.addressBookQuery).toHaveBeenCalledTimes(2);
      expect(client.fetchVCards).toHaveBeenCalledTimes(1);
    });

    it("surfaces a failure that is not the server declining the query", async () => {
      const client = await mockClient();
      client.addressBookQuery.mockRejectedValueOnce(new Error("socket hang up"));
      await expect(service.searchContacts(BOOK, "ada")).rejects.toBeInstanceOf(Error);
      expect(client.fetchVCards).not.toHaveBeenCalled();
    });

    it("never asks the server when serverSearch is off", async () => {
      const client = await mockClient();
      const offline = new CardDavService(
        { url: "https://cloud.example.com/", username: "m", password: "p" },
        { serverSearch: false },
      );
      client.fetchVCards.mockResolvedValueOnce([
        { url: `${BOOK}1.vcf`, etag: '"e"', data: card("1", "Ada") },
      ]);
      expect((await offline.searchContacts(BOOK, "ada")).map((c) => c.uid)).toEqual(["1"]);
      expect(client.addressBookQuery).not.toHaveBeenCalled();
    });
  });

  describe("findContacts", () => {
    const BOOK = "https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/contacts/";
    const card = (uid: string, fn = "Ada", extra = "") =>
      `BEGIN:VCARD\nVERSION:3.0\nUID:${uid}\nFN:${fn}\n${extra}END:VCARD`;
    const stored = (uid: string, data = card(uid)) => ({
      url: `${BOOK}${uid}.vcf`,
      etag: '"e"',
      data,
    });
    const hit = (href: string, data: string) => ({
      href,
      props: { getetag: '"e"', addressData: { _cdata: data } },
    });
    /** What tsdav throws when the server has nothing at the requested URL. */
    const NOT_THERE = new Error("Collection query failed: 404 Not Found. ");

    /**
     * A book on the mocked server: `atUrl` answers a read of one card's URL,
     * `whole` a read of the whole book, `query` the filtered REPORT.
     */
    async function book(opts: { atUrl?: unknown; query?: unknown; whole?: unknown[] }) {
      const { __mockClient: client } = (await import("tsdav")) as any;
      const answer = async (value: unknown) => {
        if (value instanceof Error) throw value;
        return value;
      };
      client.fetchVCards.mockReset();
      client.fetchVCards.mockImplementation((params: { objectUrls?: string[] }) =>
        answer(params.objectUrls ? (opts.atUrl ?? NOT_THERE) : (opts.whole ?? [])),
      );
      client.addressBookQuery.mockReset();
      client.addressBookQuery.mockImplementation(() => answer(opts.query ?? []));
      return client;
    }

    afterEach(async () => {
      const { __mockClient: client } = (await import("tsdav")) as any;
      client.fetchVCards.mockReset().mockResolvedValue([]);
      client.addressBookQuery
        .mockReset()
        .mockRejectedValue(new Error("Collection query failed: 403 Forbidden. "));
    });

    const wholeBookReads = (client: any) =>
      client.fetchVCards.mock.calls.filter(([p]: any[]) => !p.objectUrls).length;

    it("reads the card at <book>/<uid>.vcf and asks nothing else", async () => {
      const client = await book({ atUrl: [stored("u-1", card("u-1", "Ada", "X-CUSTOM:kept\n"))] });
      const [summary] = await service.findContacts(BOOK, "u-1");
      expect(summary).toMatchObject({ uid: "u-1", fullName: "Ada", otherProperties: [] });
      const [full] = await service.findContacts(BOOK, "u-1", { detailLevel: "full" });
      expect(full.otherProperties).toEqual(["X-CUSTOM:kept"]);
      expect(client.fetchVCards.mock.calls[0][0].objectUrls).toEqual([`${BOOK}u-1.vcf`]);
      expect(client.fetchVCards).toHaveBeenCalledTimes(2);
      expect(client.addressBookQuery).not.toHaveBeenCalled();
    });

    it("builds that URL inside the book when the reference has no trailing slash", async () => {
      const client = await book({ atUrl: [stored("u-1")] });
      await service.findContacts(BOOK.slice(0, -1), "u-1");
      expect(client.fetchVCards.mock.calls[0][0].objectUrls).toEqual([`${BOOK}u-1.vcf`]);
    });

    it("asks for the UID when nothing is stored at that URL", async () => {
      const client = await book({ query: [hit("/dav/contacts/random.vcf", card("u-1"))] });
      expect((await service.findContacts(BOOK, "u-1")).map((c) => c.uid)).toEqual(["u-1"]);
      expect(client.addressBookQuery).toHaveBeenCalledTimes(1);
      expect(client.addressBookQuery.mock.calls[0][0].filters["prop-filter"]).toEqual({
        _attributes: { name: "UID" },
        "text-match": {
          // Not "equals": a server compares "UID: u-1" with its leading space.
          _attributes: { collation: "i;unicode-casemap", "match-type": "contains" },
          _text: "u-1",
        },
      });
      expect(wholeBookReads(client)).toBe(0);
    });

    it("drops the longer UIDs a contains filter also returns", async () => {
      await book({
        query: [hit("/dav/contacts/a.vcf", card("u-10")), hit("/dav/contacts/b.vcf", card("u-1"))],
      });
      expect((await service.findContacts(BOOK, "u-1")).map((c) => c.uid)).toEqual(["u-1"]);
    });

    it("does not trust the URL: another contact stored there is not the answer", async () => {
      await book({
        atUrl: [stored("u-1", card("U-1", "Someone Else"))],
        query: [hit("/dav/contacts/random.vcf", card("u-1", "Ada"))],
      });
      expect((await service.findContacts(BOOK, "u-1")).map((c) => c.fullName)).toEqual(["Ada"]);
    });

    it("returns nothing for an unknown UID without reading the whole book", async () => {
      const client = await book({ query: [hit("/dav/contacts/x.vcf", card("U-1"))] });
      expect(await service.findContacts(BOOK, "u-1")).toEqual([]);
      expect(wholeBookReads(client)).toBe(0);
    });

    it("returns every card the query finds with that UID", async () => {
      await book({
        query: [
          hit("/dav/contacts/a.vcf", card("u-1", "Ada")),
          hit("/dav/contacts/b.vcf", card("u-1", "Ada again")),
        ],
      });
      expect(await service.findContacts(BOOK, "u-1")).toHaveLength(2);
    });

    it("reads the whole book when the server rejects the query, and from then on", async () => {
      const client = await book({
        query: new Error("Collection query failed: 501 Not Implemented. "),
        whole: [stored("u-1"), stored("u-2")],
      });
      expect((await service.findContacts(BOOK, "u-1")).map((c) => c.uid)).toEqual(["u-1"]);
      expect((await service.findContacts(BOOK, "u-2")).map((c) => c.uid)).toEqual(["u-2"]);
      expect(client.addressBookQuery).toHaveBeenCalledTimes(1);
      expect(client.fetchVCards).toHaveBeenCalledTimes(3);
    });

    it("only ever reads the whole book when serverSearch is off", async () => {
      const client = await book({ atUrl: [stored("u-1")], whole: [stored("u-1")] });
      const offline = new CardDavService(
        { url: "https://cloud.example.com/", username: "m", password: "p" },
        { serverSearch: false },
      );
      expect((await offline.findContacts(BOOK, "u-1")).map((c) => c.uid)).toEqual(["u-1"]);
      expect(client.addressBookQuery).not.toHaveBeenCalled();
      expect(client.fetchVCards).toHaveBeenCalledTimes(1);
      expect(wholeBookReads(client)).toBe(1);
    });

    it("surfaces a lost connection instead of asking again", async () => {
      const client = await book({ atUrl: new TypeError("fetch failed") });
      await expect(service.findContacts(BOOK, "u-1")).rejects.toBeInstanceOf(Error);
      expect(client.fetchVCards).toHaveBeenCalledTimes(1);
      expect(client.addressBookQuery).not.toHaveBeenCalled();
    });

    it.each(["../work/u-1", "a/b", "a%2Fb", "a?b", "a#b", "a b", "ü-1"])(
      "never turns the UID %j into a URL",
      async (uid) => {
        const client = await book({ query: [hit("/dav/contacts/x.vcf", card(uid))] });
        expect((await service.findContacts(BOOK, uid)).map((c) => c.uid)).toEqual([uid]);
        expect(client.fetchVCards).not.toHaveBeenCalled();
      },
    );

    it.each(["a\\,b", "a&amp;b", "a\u0001b", ""])(
      "compares the UID %j here, because a query could not express it",
      async (uid) => {
        const client = await book({ whole: [stored("other"), stored("x", card(uid))] });
        expect((await service.findContacts(BOOK, uid)).map((c) => c.uid)).toEqual([uid]);
        expect(client.addressBookQuery).not.toHaveBeenCalled();
        expect(wholeBookReads(client)).toBe(1);
      },
    );
  });

  describe("resolveContact", () => {
    it("returns resolved shape for a single name match", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/1.vcf",
          etag: '"e1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:1\nFN:John Doe\nEMAIL:john@test.com\nEMAIL:john2@test.com\nEND:VCARD",
        },
      ]);

      await service.connect();
      const result = await service.resolveContact(
        "/dav/addressbooks/users/miguel/contacts/",
        "John",
      );
      expect(result).toEqual({
        status: "resolved",
        fullName: "John Doe",
        email: "john@test.com",
      });
    });

    it("returns not_found shape when no match found", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([]);

      await service.connect();
      const result = await service.resolveContact(
        "/dav/addressbooks/users/miguel/contacts/",
        "Nobody",
      );
      if (result.status !== "not_found")
        throw new Error(`expected not_found, got ${result.status}`);
      expect(result.message).toContain("Nobody");
    });

    it("returns not_found shape when match has no email", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/1.vcf",
          etag: '"e1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:1\nFN:John Doe\nEND:VCARD",
        },
      ]);

      await service.connect();
      const result = await service.resolveContact(
        "/dav/addressbooks/users/miguel/contacts/",
        "John",
      );
      expect(result.status).toBe("not_found");
    });
  });

  describe("otherProperties preservation", () => {
    it("preserves otherProperties through update round-trip", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.updateVCard.mockClear();
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/uid-1.vcf",
          etag: '"etag1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:uid-1\nFN:Test\nEMAIL:test@test.com\nX-CUSTOM:keepme\nEND:VCARD",
        },
      ]);

      await service.connect();
      await service.updateContact("/dav/addressbooks/users/miguel/contacts/", "uid-1", {
        fullName: "Updated Name",
      });

      const updateCall = __mockClient.updateVCard.mock.calls[0][0];
      expect(updateCall.vCard.data).toContain("X-CUSTOM:keepme");
      expect(updateCall.vCard.data).toContain("FN:Updated Name");
    });
  });

  describe("HTTP error surfacing", () => {
    const CARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:h-1\r\nFN:Alice Smith\r\nEND:VCARD";

    it("updateContact throws CONTACT_CONFLICT on 412", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([{ url: "u", etag: '"e1"', data: CARD }]);
      __mockClient.updateVCard.mockResolvedValueOnce({
        ok: false,
        status: 412,
        statusText: "Precondition Failed",
      });

      await service.connect();
      await expect(service.updateContact("book", "h-1", { title: "x" })).rejects.toMatchObject({
        code: "CONTACT_CONFLICT",
      });
    });

    it("deleteContact throws on 403 instead of reporting success", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([{ url: "u", etag: '"e1"', data: CARD }]);
      __mockClient.deleteVCard.mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: "Forbidden",
      });

      await service.connect();
      await expect(service.deleteContact("book", "h-1")).rejects.toThrow(/403/);
    });

    it("failed login does not leave a half-connected client", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.login.mockClear();
      __mockClient.login.mockRejectedValueOnce(new Error("bad credentials"));
      await expect(service.connect()).rejects.toThrow();

      // second attempt must try login again, not silently reuse a dead client
      __mockClient.login.mockResolvedValueOnce(undefined);
      __mockClient.fetchAddressBooks.mockResolvedValueOnce([]);
      await service.listAddressBooks();
      expect(__mockClient.login).toHaveBeenCalledTimes(2);
    });
  });

  describe("multi-term search", () => {
    it("supports multi-term tokenized search with AND semantics", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchVCards.mockResolvedValueOnce([
        {
          url: "/dav/contacts/1.vcf",
          etag: '"e1"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:1\nFN:John Doe\nEMAIL;TYPE=work:john@acme.com\nORG:ACME\nEND:VCARD",
        },
        {
          url: "/dav/contacts/2.vcf",
          etag: '"e2"',
          data: "BEGIN:VCARD\nVERSION:3.0\nUID:2\nFN:Jane Acme\nEMAIL:jane@other.com\nEND:VCARD",
        },
      ]);

      await service.connect();
      const results = await service.searchContacts(
        "/dav/addressbooks/users/miguel/contacts/",
        "acme john",
      );
      expect(results).toHaveLength(1);
      expect(results[0].uid).toBe("1");
    });
  });

  describe("moveContacts / copyContacts", () => {
    const BOOK_A = "/dav/addressbooks/users/miguel/contacts/";
    const BOOK_B = "/dav/addressbooks/users/miguel/work/";

    const vcard = (uid: string, fullName: string) =>
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `UID:${uid}`,
        `FN:${fullName}`,
        `N:${fullName.split(" ")[1] ?? ""};${fullName.split(" ")[0]};;;`,
        "EMAIL;TYPE=work:someone@example.com",
        "END:VCARD",
      ].join("\r\n");

    // The suite's beforeEach rebuilds the service but not the shared tsdav
    // mock, so call counts carry over between tests. Anything this block
    // asserts on is reset here.
    const seedSource = async (entries: Array<{ uid: string; name: string }>) => {
      const { __mockClient } = (await import("tsdav")) as any;
      for (const spy of [
        __mockClient.fetchVCards,
        __mockClient.createVCard,
        __mockClient.deleteVCard,
      ]) {
        spy.mockClear();
      }
      __mockClient.createVCard.mockResolvedValue({ ok: true });
      __mockClient.fetchVCards.mockResolvedValue(
        entries.map((e) => ({
          url: `${BOOK_A}${e.uid}.vcf`,
          etag: `"etag-${e.uid}"`,
          data: vcard(e.uid, e.name),
        })),
      );
      return __mockClient;
    };

    const okMove = () =>
      vi.fn().mockResolvedValue({ ok: true, status: 201, statusText: "Created" } as Response);

    const groupCard = (uid: string, fullName: string, members: string[]) =>
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `UID:${uid}`,
        `FN:${fullName}`,
        "X-ADDRESSBOOKSERVER-KIND:group",
        ...members.map((m) => `X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:${m}`),
        "END:VCARD",
      ].join("\r\n");

    /** A person and a group that names them, both in the source book. */
    const seedWithGroup = async () => {
      const mock = await seedSource([{ uid: "u1", name: "Jane Doe" }]);
      mock.fetchVCards.mockResolvedValue([
        { url: `${BOOK_A}u1.vcf`, etag: '"etag-u1"', data: vcard("u1", "Jane Doe") },
        { url: `${BOOK_A}g1.vcf`, etag: '"etag-g1"', data: groupCard("g1", "Team", ["u1"]) },
      ]);
      return mock;
    };

    describe("fetchNamed", () => {
      const card = (uid: string, file = uid) => ({
        url: `${BOOK_A}${file}.vcf`,
        etag: `"etag-${uid}"`,
        data: vcard(uid, "Jane Doe"),
      });
      const BOOK_URL = `https://dav.example.com${BOOK_A}`;
      const seed = async (first: unknown) => {
        const client = await seedSource([]);
        client.fetchVCards.mockReset();
        if (first instanceof Error) client.fetchVCards.mockRejectedValueOnce(first);
        else client.fetchVCards.mockResolvedValueOnce(first);
        return client;
      };

      it("asks for each named card at its usual URL, once", async () => {
        const client = await seed([card("u2"), card("u1")]);
        const entries = await service.fetchNamed(BOOK_URL.replace(/\/$/, ""), ["u1", "u2", "u1"]);
        expect(entries?.map((e) => e.contact.uid)).toEqual(["u1", "u2"]);
        expect(entries?.[0].located).toMatchObject({ url: `${BOOK_A}u1.vcf`, etag: '"etag-u1"' });
        expect(client.fetchVCards.mock.calls.map(([a]: any) => a.objectUrls)).toEqual([
          [`${BOOK_URL}u1.vcf`, `${BOOK_URL}u2.vcf`],
        ]);
      });

      it.each([
        ["a card is not there", new Error("Collection query failed: 404 Not Found. ")],
        ["the answer is incomplete", new Error("VCard fetch failed: incomplete response")],
        ["the server refuses the request", new Error("Collection query failed: 500 Oops. ")],
        ["a card at the URL has another UID", [card("u1"), card("other", "u2")]],
        ["the UID differs in case only", [card("u1"), card("U2", "u2")]],
        ["a card comes without its data", [card("u1"), { url: `${BOOK_A}u2.vcf` }]],
      ])("moves from the whole book when %s", async (_why, first) => {
        const client = await seed(first);
        client.fetchVCards.mockResolvedValueOnce([card("u1"), card("u2", "odd name")]);
        const fetchMock = okMove();
        vi.stubGlobal("fetch", fetchMock);

        const outcome = await service.moveContacts(BOOK_URL, BOOK_B, ["u1", "u2"]);

        expect(outcome).toEqual({ transferred: [{ uid: "u1" }, { uid: "u2" }], failed: [] });
        expect(client.fetchVCards).toHaveBeenCalledTimes(2);
        expect(client.fetchVCards.mock.calls[1][0].objectUrls).toBeUndefined();
        expect(fetchMock.mock.calls[1][0]).toContain("odd%20name.vcf");
      });

      it.each(
        [
          ["", "a/b", "../x", "a%2Fb", "a?b", "a b", "a:b", "ä"].map((uid) => [uid]),
          [Array.from({ length: 101 }, (_, i) => `u${i}`)],
        ].flat(),
      )("does not ask for %j", async (...uids) => {
        const client = await seed([]);
        expect(await service.fetchNamed(BOOK_URL, uids.flat())).toBeUndefined();
        expect(client.fetchVCards).not.toHaveBeenCalled();
      });

      it("does not ask when server lookups are turned off", async () => {
        const client = await seed([card("u1")]);
        const off = new CardDavService(
          { url: "https://dav.example.com", username: "u", password: "p" } as any,
          { serverSearch: false },
        );
        expect(await off.fetchNamed(BOOK_URL, ["u1"])).toBeUndefined();
        expect(client.fetchVCards).not.toHaveBeenCalled();
      });

      it("reports a lost connection instead of trying the whole book", async () => {
        const client = await seed(new TypeError("fetch failed"));
        await expect(service.moveContacts(BOOK_URL, BOOK_B, ["u1"])).rejects.toThrow(
          "fetch failed",
        );
        expect(client.fetchVCards).toHaveBeenCalledTimes(1);
      });
    });

    describe("groups are refused per contact", () => {
      it("moveContacts skips a group and moves the rest of the batch", async () => {
        await seedWithGroup();
        const fetchMock = okMove();
        vi.stubGlobal("fetch", fetchMock);

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["g1", "u1"]);

        expect(outcome.transferred).toEqual([{ uid: "u1" }]);
        expect(outcome.failed).toEqual([{ uid: "g1", message: expect.stringMatching(/group/) }]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      it("copyContacts skips a group and copies the rest of the batch", async () => {
        const mock = await seedWithGroup();

        const outcome = await service.copyContacts(BOOK_A, BOOK_B, ["g1", "u1"]);

        expect(outcome.transferred.map((t) => t.uid)).toEqual(["u1"]);
        expect(outcome.failed).toEqual([{ uid: "g1", message: expect.stringMatching(/group/) }]);
        expect(mock.createVCard).toHaveBeenCalledTimes(1);
      });
    });

    describe("moveContacts", () => {
      it("issues one MOVE per contact, with Destination, Overwrite and If-Match", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        const fetchMock = okMove();
        vi.stubGlobal("fetch", fetchMock);

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(outcome.transferred).toEqual([{ uid: "u1" }]);
        expect(outcome.failed).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toContain(`${BOOK_A}u1.vcf`);
        expect(init.method).toBe("MOVE");
        expect(init.headers.Destination).toContain(`${BOOK_B}u1.vcf`);
        // Overwrite: F keeps a move from clobbering a contact already filed
        // under that name in the target.
        expect(init.headers.Overwrite).toBe("F");
        expect(init.headers["If-Match"]).toBe('"etag-u1"');
        expect(init.headers.Authorization).toMatch(/^Basic /);
      });

      it("preserves the UID — a moved contact is the same person, filed elsewhere", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        vi.stubGlobal("fetch", okMove());

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(outcome.transferred[0].uid).toBe("u1");
        expect(outcome.transferred[0].newUid).toBeUndefined();
      });

      it("reads the source book once for the whole batch", async () => {
        const client = await seedSource([
          { uid: "u1", name: "Jane Doe" },
          { uid: "u2", name: "John Roe" },
          { uid: "u3", name: "Ann Poe" },
        ]);
        client.fetchVCards.mockClear();
        vi.stubGlobal("fetch", okMove());

        await service.moveContacts(BOOK_A, BOOK_B, ["u1", "u2", "u3"]);

        // One read, not one per contact — the per-contact lookup scans the
        // whole book, so N reads would be N full scans.
        expect(client.fetchVCards).toHaveBeenCalledTimes(1);
      });

      it("reports an unknown UID without stranding the rest of the batch", async () => {
        await seedSource([
          { uid: "u1", name: "Jane Doe" },
          { uid: "u3", name: "Ann Poe" },
        ]);
        vi.stubGlobal("fetch", okMove());

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1", "missing", "u3"]);

        expect(outcome.transferred.map((t) => t.uid)).toEqual(["u1", "u3"]);
        expect(outcome.failed).toEqual([
          { uid: "missing", message: expect.stringContaining("not found") },
        ]);
      });

      it("retries once on 412, since the source may simply have been re-read", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 412, statusText: "Precondition Failed" })
          .mockResolvedValueOnce({ ok: true, status: 201, statusText: "Created" });
        vi.stubGlobal("fetch", fetchMock);

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(outcome.transferred).toEqual([{ uid: "u1" }]);
      });

      it("names the real cause when the contact left the source before the 412 retry", async () => {
        const client = await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({ ok: false, status: 412, statusText: "Precondition Failed" }),
        );
        // The retry re-reads the source and finds nothing: the contact was
        // moved or deleted concurrently. Reporting the generic 412 message
        // here would name two causes that are both wrong.
        client.fetchVCards.mockResolvedValueOnce([
          {
            url: `${BOOK_A}u1.vcf`,
            etag: '"etag-u1"',
            data: vcard("u1", "Jane Doe"),
          },
        ]);
        client.fetchVCards.mockResolvedValue([]);

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(outcome.transferred).toEqual([]);
        expect(outcome.failed[0].message).toMatch(/no longer in the source address book/);
        expect(outcome.failed[0].message).not.toMatch(/already exists/);
      });

      it("names both causes when a 412 survives the retry", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({ ok: false, status: 412, statusText: "Precondition Failed" }),
        );

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(outcome.transferred).toEqual([]);
        expect(outcome.failed[0].message).toMatch(/already exists.*or the source changed/s);
      });

      it("maps a 403 to a read-only-target hint", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden" }),
        );

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(outcome.failed[0].message).toMatch(/read-only/);
      });

      it("keeps the Destination inside a target book URL written without a trailing slash", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        const fetchMock = okMove();
        vi.stubGlobal("fetch", fetchMock);

        // findAddressBook returns a URL ref verbatim, so a caller may well pass
        // the book URL with no trailing slash. RFC 3986 relative resolution
        // replaces the last segment of such a base, which put the MOVE one
        // directory above the target book.
        await service.moveContacts(BOOK_A, BOOK_B.replace(/\/$/, ""), ["u1"]);

        const destination = fetchMock.mock.calls[0][1].headers.Destination;
        expect(destination).toContain(`${BOOK_B}u1.vcf`);
        expect(destination).not.toMatch(/\/miguel\/u1\.vcf$/);
      });

      it("processes a repeated UID once", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        const fetchMock = okMove();
        vi.stubGlobal("fetch", fetchMock);

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1", "u1"]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(outcome.transferred).toEqual([{ uid: "u1" }]);
        expect(outcome.failed).toEqual([]);
      });

      it("does not blame only the target for a 403 — either end can refuse", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden" }),
        );

        const outcome = await service.moveContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(outcome.failed[0].message).toMatch(/source or target/);
      });
    });

    describe("copyContacts", () => {
      it("writes a copy into the target with a fresh UID", async () => {
        const client = await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        client.createVCard.mockClear();

        const outcome = await service.copyContacts(BOOK_A, BOOK_B, ["u1"]);

        expect(client.createVCard).toHaveBeenCalledTimes(1);
        const call = client.createVCard.mock.calls[0][0];
        expect(call.addressBook.url).toBe(BOOK_B);

        const newUid = outcome.transferred[0].newUid!;
        expect(newUid).toBeDefined();
        // Two vCards sharing a UID in one account is a sync hazard, so the
        // copy is a distinct object.
        expect(newUid).not.toBe("u1");
        expect(call.vCardString).toContain(`UID:${newUid}`);
        expect(call.vCardString).not.toContain("UID:u1");
        expect(call.filename).toBe(`${newUid}.vcf`);
      });

      it("reports the original UID alongside the new one", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        const outcome = await service.copyContacts(BOOK_A, BOOK_B, ["u1"]);
        expect(outcome.transferred[0].uid).toBe("u1");
      });

      it("carries the contact's fields through the copy", async () => {
        const client = await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        await service.copyContacts(BOOK_A, BOOK_B, ["u1"]);
        const { vCardString } = client.createVCard.mock.calls[0][0];
        expect(vCardString).toContain("FN:Jane Doe");
        expect(vCardString).toContain("someone@example.com");
      });

      it("leaves the original in place — nothing is deleted", async () => {
        const client = await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        await service.copyContacts(BOOK_A, BOOK_B, ["u1"]);
        expect(client.deleteVCard).not.toHaveBeenCalled();
      });

      it("gives each copy in a batch its own UID", async () => {
        const client = await seedSource([
          { uid: "u1", name: "Jane Doe" },
          { uid: "u2", name: "John Roe" },
        ]);
        const outcome = await service.copyContacts(BOOK_A, BOOK_B, ["u1", "u2"]);
        const [a, b] = outcome.transferred.map((t) => t.newUid);
        expect(a).not.toBe(b);
        expect(client.createVCard).toHaveBeenCalledTimes(2);
      });

      it("processes a repeated UID once", async () => {
        const client = await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        const outcome = await service.copyContacts(BOOK_A, BOOK_B, ["u1", "u1"]);
        expect(client.createVCard).toHaveBeenCalledTimes(1);
        expect(outcome.transferred).toHaveLength(1);
      });

      it("reports a failed write without stranding the rest", async () => {
        const client = await seedSource([
          { uid: "u1", name: "Jane Doe" },
          { uid: "u2", name: "John Roe" },
        ]);
        client.createVCard
          .mockResolvedValueOnce({ ok: false, statusText: "Insufficient Storage" })
          .mockResolvedValueOnce({ ok: true });

        const outcome = await service.copyContacts(BOOK_A, BOOK_B, ["u1", "u2"]);

        expect(outcome.failed).toHaveLength(1);
        expect(outcome.failed[0].uid).toBe("u1");
        expect(outcome.transferred.map((t) => t.uid)).toEqual(["u2"]);
      });
    });

    describe("shared validation", () => {
      it.each([
        ["moveContacts", (s: CardDavService) => s.moveContacts(BOOK_A, BOOK_A, ["u1"])],
        ["copyContacts", (s: CardDavService) => s.copyContacts(BOOK_A, BOOK_A, ["u1"])],
      ])("%s refuses a transfer into the source book", async (_name, run) => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        await expect(run(service)).rejects.toThrow(/source and target address books are the same/);
      });

      it("treats a trailing slash as the same collection", async () => {
        await seedSource([{ uid: "u1", name: "Jane Doe" }]);
        await expect(
          service.moveContacts(BOOK_A, BOOK_A.replace(/\/$/, ""), ["u1"]),
        ).rejects.toThrow(/same/);
      });

      it.each([
        ["moveContacts", (s: CardDavService) => s.moveContacts(BOOK_A, BOOK_B, [])],
        ["copyContacts", (s: CardDavService) => s.copyContacts(BOOK_A, BOOK_B, [])],
      ])("%s refuses an empty uid list", async (_name, run) => {
        await expect(run(service)).rejects.toThrow(/at least one contact/);
      });
    });
  });
});

describe("CardDavService detailLevel", () => {
  const sampleVCard = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:uid-1",
    "FN:Jane",
    "EMAIL;TYPE=WORK:jane@example.com",
    "PHOTO;ENCODING=b;TYPE=JPEG:fakebinary",
    "X-CUSTOM-EXT:keep-me",
    "END:VCARD",
  ].join("\r\n");

  it('fetchContacts with detailLevel="summary" drops otherProperties and photo', async () => {
    const service = new CardDavService({ url: "https://x", username: "u", password: "p" });
    // A server that ignores the request for part of a card and sends it whole.
    (service as any).client = {
      addressBookQuery: vi
        .fn()
        .mockResolvedValue([{ href: "/book/1.vcf", props: { addressData: sampleVCard } }]),
    };
    const contacts = await service.fetchContacts("book", { detailLevel: "summary" });
    expect(contacts).toHaveLength(1);
    expect(contacts[0].otherProperties).toEqual([]);
    expect(JSON.stringify(contacts[0])).not.toContain("fakebinary");
    expect(contacts[0].emails[0].value).toBe("jane@example.com");
  });

  it('fetchContacts with detailLevel="full" preserves otherProperties (minus Apple internals stripped by parser)', async () => {
    const service = new CardDavService({
      url: "https://x",
      username: "u",
      password: "p",
    });
    (service as any).client = {
      fetchVCards: vi.fn().mockResolvedValue([{ url: "x", data: sampleVCard, etag: "" }]),
    };
    const contacts = await service.fetchContacts("book", { detailLevel: "full" });
    expect(contacts[0].otherProperties.join("|")).toContain("X-CUSTOM-EXT");
    expect(contacts[0].otherProperties.join("|")).not.toContain("PHOTO");
  });

  it("fetchContacts defaults to summary when detailLevel omitted", async () => {
    const service = new CardDavService({ url: "https://x", username: "u", password: "p" });
    // A server that ignores the request for part of a card and sends it whole.
    (service as any).client = {
      addressBookQuery: vi
        .fn()
        .mockResolvedValue([{ href: "/book/1.vcf", props: { addressData: sampleVCard } }]),
    };
    const contacts = await service.fetchContacts("book");
    expect(contacts[0].otherProperties).toEqual([]);
  });
});

describe("CardDavService.resolveContact", () => {
  const mkVCard = (uid: string, fn: string, email?: string) =>
    [
      "BEGIN:VCARD",
      "VERSION:3.0",
      `UID:${uid}`,
      `FN:${fn}`,
      email ? `EMAIL;TYPE=WORK:${email}` : "",
      "END:VCARD",
    ]
      .filter(Boolean)
      .join("\r\n");

  it("returns resolved shape on single match", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: vi
        .fn()
        .mockResolvedValue([
          { url: "1", data: mkVCard("u1", "Patrick Wilson", "n@t.com"), etag: "" },
        ]),
    };
    const r = await service.resolveContact("book", "Patrick");
    expect(r).toEqual({
      status: "resolved",
      fullName: "Patrick Wilson",
      email: "n@t.com",
      emailType: "work",
    });
  });

  it("returns ambiguous shape with candidates sorted by fullName on multi-match", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: vi.fn().mockResolvedValue([
        { url: "1", data: mkVCard("u1", "Alice Smith", "r@x.com"), etag: "" },
        { url: "2", data: mkVCard("u2", "Alice Brown", "a@y.com"), etag: "" },
        { url: "3", data: mkVCard("u3", "Alice Lee", "w@z.com"), etag: "" },
      ]),
    };
    const r = await service.resolveContact("book", "Alice");
    if (r.status !== "ambiguous") throw new Error(`expected ambiguous, got ${r.status}`);
    expect(r.candidates.map((c) => c.fullName)).toEqual([
      "Alice Brown",
      "Alice Lee",
      "Alice Smith",
    ]);
    expect(r.candidates[0]).toMatchObject({
      fullName: "Alice Brown",
      email: "a@y.com",
      uid: "u2",
    });
  });

  it("returns not_found shape when no match", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: vi.fn().mockResolvedValue([]),
    };
    const r = await service.resolveContact("book", "Nobody");
    if (r.status !== "not_found") throw new Error(`expected not_found, got ${r.status}`);
    expect(r.message).toContain("Nobody");
  });

  it("ambiguous candidates skip contacts without email", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: vi.fn().mockResolvedValue([
        { url: "1", data: mkVCard("u1", "Alice One", "one@x.com"), etag: "" },
        { url: "2", data: mkVCard("u2", "Alice Two"), etag: "" },
        { url: "3", data: mkVCard("u3", "Alice Three", "three@x.com"), etag: "" },
      ]),
    };
    const r = await service.resolveContact("book", "Alice");
    if (r.status !== "ambiguous") throw new Error(`expected ambiguous, got ${r.status}`);
    expect(r.candidates.length).toBe(2);
    expect(r.candidates.every((c) => c.email.length > 0)).toBe(true);
  });

  describe("email selection", () => {
    const card = (uid: string, fn: string, emails: string[]) =>
      ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${fn}`, ...emails, "END:VCARD"].join("\r\n");
    const serviceWith = (...cards: string[]) => {
      const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
      (service as any).client = {
        fetchVCards: vi
          .fn()
          .mockResolvedValue(cards.map((data, i) => ({ url: String(i), data, etag: "" }))),
      };
      return service;
    };
    // The issue's example: the preferred address is not the first one.
    const firstLast = card("u1", "First Last", [
      "EMAIL;TYPE=WORK:first.last@company.com",
      "EMAIL;TYPE=HOME,pref:personal@example.com",
    ]);

    it("resolves to the preferred email when it is not first", async () => {
      const r = await serviceWith(firstLast).resolveContact("book", "First");
      expect(r).toEqual({
        status: "resolved",
        fullName: "First Last",
        email: "personal@example.com",
        emailType: "home",
      });
    });

    it("recognizes vCard 4 PREF=1", async () => {
      const c = card("u1", "First Last", [
        "EMAIL;TYPE=work:w@x.com",
        "EMAIL;TYPE=home;PREF=1:h@x.com",
      ]);
      const r = await serviceWith(c).resolveContact("book", "First");
      expect(r).toMatchObject({ status: "resolved", email: "h@x.com" });
    });

    it("selects by emailType even when another type is preferred", async () => {
      const r = await serviceWith(firstLast).resolveContact("book", "First", {
        emailType: "Work",
      });
      expect(r).toEqual({
        status: "resolved",
        fullName: "First Last",
        email: "first.last@company.com",
        emailType: "work",
      });
    });

    it("prefers the preferred email among several of the requested type", async () => {
      const c = card("u1", "First Last", [
        "EMAIL;TYPE=work:old@company.com",
        "EMAIL;TYPE=work,pref:new@company.com",
      ]);
      const r = await serviceWith(c).resolveContact("book", "First", { emailType: "work" });
      expect(r).toMatchObject({ status: "resolved", email: "new@company.com" });
    });

    it("matches one token of a multi-type email", async () => {
      const c = card("u1", "First Last", [
        "EMAIL;TYPE=home:h@x.com",
        "EMAIL;TYPE=work,internet,x-school:ws@x.com",
      ]);
      const r = await serviceWith(c).resolveContact("book", "First", { emailType: "work" });
      expect(r).toMatchObject({ status: "resolved", email: "ws@x.com" });
    });

    it("is not_found, not a different type, when no email has the requested type", async () => {
      const c = card("u1", "First Last", ["EMAIL;TYPE=home,pref:h@x.com"]);
      const r = await serviceWith(c).resolveContact("book", "First", { emailType: "work" });
      if (r.status !== "not_found") throw new Error(`expected not_found, got ${r.status}`);
      expect(r.message).toContain("work");
      expect(r.message).toContain("First");
    });

    it("applies the same rule to ambiguous candidates, dropping those without the type", async () => {
      const r = await serviceWith(
        firstLast,
        card("u2", "First Other", ["EMAIL;TYPE=home:other@example.com"]),
        card("u3", "First Third", [
          "EMAIL;TYPE=home:third@example.com",
          "EMAIL;TYPE=work:third@company.com",
        ]),
      ).resolveContact("book", "First", { emailType: "work" });
      if (r.status !== "ambiguous") throw new Error(`expected ambiguous, got ${r.status}`);
      expect(r.candidates).toEqual([
        { fullName: "First Last", email: "first.last@company.com", emailType: "work", uid: "u1" },
        { fullName: "First Third", email: "third@company.com", emailType: "work", uid: "u3" },
      ]);
    });

    it("ambiguous candidates take the preferred email without emailType", async () => {
      const r = await serviceWith(
        firstLast,
        card("u2", "First Other", ["EMAIL;TYPE=home:other@example.com"]),
      ).resolveContact("book", "First");
      if (r.status !== "ambiguous") throw new Error(`expected ambiguous, got ${r.status}`);
      expect(r.candidates[0]).toMatchObject({ uid: "u1", email: "personal@example.com" });
    });

    it("keeps the first email when none is preferred and no type is asked", async () => {
      const c = card("u1", "First Last", ["EMAIL:a@x.com", "EMAIL;TYPE=work:b@x.com"]);
      const r = await serviceWith(c).resolveContact("book", "First");
      // No TYPE on the chosen address, so no emailType either.
      expect(r).toEqual({ status: "resolved", fullName: "First Last", email: "a@x.com" });
    });
  });
});

describe("CardDavService.updateContact clearing fields", () => {
  const CARD = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:clr-1",
    "FN:Alice Smith",
    "N:Smith;Alice;Beth;Dr.;Jr.",
    "EMAIL;TYPE=work:alice@work.example",
    "TEL;TYPE=cell:+1 555 0100",
    "ORG:Acme Corp;Engineering",
    "NOTE:old note",
    "NICKNAME:Al",
    "X-SOCIALPROFILE;type=twitter:https://twitter.com/alice",
    "END:VCARD",
  ].join("\r\n");

  async function updateWith(updates: Record<string, unknown>): Promise<string> {
    const { __mockClient } = (await import("tsdav")) as any;
    __mockClient.updateVCard.mockClear();
    __mockClient.fetchVCards.mockResolvedValueOnce([
      { url: "https://dav.example.com/c/clr-1.vcf", etag: '"e1"', data: CARD },
    ]);
    __mockClient.updateVCard.mockResolvedValueOnce({ ok: true });
    const service = new CardDavService({
      url: "https://dav.example.com/",
      username: "u",
      password: "p",
    });
    await service.updateContact("https://dav.example.com/c/", "clr-1", updates as any);
    return __mockClient.updateVCard.mock.calls[0][0].vCard.data as string;
  }

  it("null clears a scalar field while undefined keeps it", async () => {
    const sent = await updateWith({ note: null });
    expect(sent).not.toContain("NOTE:");
    expect(sent).toContain("NICKNAME:Al");
  });

  it("null empties a multi-valued field", async () => {
    const sent = await updateWith({ phones: null, socialProfiles: null });
    expect(sent).not.toContain("TEL");
    expect(sent).not.toContain("X-SOCIALPROFILE");
    expect(sent).toContain("EMAIL;TYPE=work:alice@work.example");
  });

  it("clearing organization keeps the orgUnits", async () => {
    const sent = await updateWith({ organization: null });
    expect(sent).toContain("ORG:;Engineering\r\n");
  });

  it("clearing organization and orgUnits together drops the ORG line", async () => {
    const sent = await updateWith({ organization: null, orgUnits: null });
    expect(sent).not.toContain("ORG:");
  });

  it("refuses to clear fullName even when called directly", async () => {
    await expect(updateWith({ fullName: null })).rejects.toThrow(/fullName cannot be cleared/);
  });

  it("clearing orgUnits keeps the organization", async () => {
    const sent = await updateWith({ orgUnits: null });
    expect(sent).toContain("ORG:Acme Corp\r\n");
  });

  it("clearing every name part drops the N line", async () => {
    const sent = await updateWith({
      firstName: null,
      lastName: null,
      middleName: null,
      namePrefix: null,
      nameSuffix: null,
    });
    expect(sent).not.toMatch(/^N:/m);
    expect(sent).toContain("FN:Alice Smith");
  });

  it("writes the newly exposed fields", async () => {
    const sent = await updateWith({
      middleName: "Grace",
      orgUnits: ["Research"],
      socialProfiles: [{ type: "mastodon", url: "https://m.example/@alice" }],
    });
    expect(sent).toContain("N:Smith;Alice;Grace;Dr.;Jr.");
    expect(sent).toContain("ORG:Acme Corp;Research");
    expect(sent).toContain("X-SOCIALPROFILE;type=mastodon:https://m.example/@alice");
    expect(sent).not.toContain("twitter");
  });
});

describe("CardDavService across address books", () => {
  const mkVCard = (uid: string, fn: string, email?: string) =>
    [
      "BEGIN:VCARD",
      "VERSION:3.0",
      `UID:${uid}`,
      `FN:${fn}`,
      email ? `EMAIL:${email}` : "",
      "END:VCARD",
    ]
      .filter(Boolean)
      .join("\r\n");
  const perBook = (cards: Record<string, string[]>) =>
    vi.fn(async ({ addressBook }: { addressBook: { url: string } }) =>
      (cards[addressBook.url] ?? []).map((data, i) => ({
        url: `${addressBook.url}${i}.vcf`,
        etag: '"e"',
        data,
      })),
    );

  it("resolveContact merges matches from several books", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: perBook({
        b1: [mkVCard("u1", "Alice Smith", "a@x.com")],
        b2: [mkVCard("u2", "Alice Brown", "b@y.com")],
      }),
    };
    const r = await service.resolveContact(["b1", "b2"], "Alice");
    if (r.status !== "ambiguous") throw new Error(`expected ambiguous, got ${r.status}`);
    expect(r.candidates.map((c) => c.uid)).toEqual(["u2", "u1"]);
  });

  it("updateContact refuses a group on every path unless the caller is update_group", async () => {
    const GROUP =
      "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:g1\r\nFN:Team\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD";
    const mk = () => {
      const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
      const updateVCard = vi.fn().mockResolvedValue({ ok: true });
      (service as any).client = {
        fetchVCards: vi.fn().mockResolvedValue([{ url: "b/g1.vcf", etag: '"e"', data: GROUP }]),
        updateVCard,
      };
      return { service, updateVCard };
    };
    // Single-book / explicit-book path: no `located`, the service reads the card itself.
    const a = mk();
    await expect(
      a.service.updateContact("b", "g1", { emails: [{ value: "t@x" }] }),
    ).rejects.toThrow(/update_group/);
    expect(a.updateVCard).not.toHaveBeenCalled();
    // Located path.
    const b = mk();
    const located = { bookUrl: "b", url: "b/g1.vcf", etag: '"e"', data: GROUP };
    await expect(b.service.updateContact("b", "g1", { note: "n" }, { located })).rejects.toThrow(
      /update_group/,
    );
    // update_group opts in.
    const c = mk();
    await c.service.updateContact("b", "g1", { members: ["u1"] }, { allowGroup: true });
    expect(c.updateVCard).toHaveBeenCalledTimes(1);
  });

  it("resolveContact never resolves to a group, even one carrying an EMAIL", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: vi.fn().mockResolvedValue([
        {
          url: "1",
          etag: "",
          data: "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:g1\r\nFN:Marketing Team\r\nEMAIL:team@x.io\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD",
        },
      ]),
    };
    expect((await service.resolveContact("b", "Marketing")).status).toBe("not_found");
  });

  it("resolveContact tags ambiguous candidates with the label of their book", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: perBook({
        b1: [mkVCard("u1", "Alice Smith", "a@x.com")],
        b2: [mkVCard("u2", "Alice Brown", "b@y.com")],
      }),
    };
    const r = await service.resolveContact(
      [
        { url: "b1", label: "Personal" },
        { url: "b2", label: "Work" },
      ],
      "Alice",
    );
    if (r.status !== "ambiguous") throw new Error(`expected ambiguous, got ${r.status}`);
    expect(r.candidates.map((c) => c.addressBook)).toEqual(["Work", "Personal"]);
  });

  it("resolveContact treats one UID in two books as one person", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: perBook({
        b1: [mkVCard("u1", "Alice Smith", "a@x.com")],
        b2: [mkVCard("u1", "Alice Smith", "a@x.com")],
      }),
    };
    expect(await service.resolveContact(["b1", "b2"], "Alice")).toEqual({
      status: "resolved",
      fullName: "Alice Smith",
      email: "a@x.com",
    });
  });

  it("locateContact returns the URL of the book holding the UID", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: perBook({ b1: [mkVCard("u1", "A")], b2: [mkVCard("u2", "B")] }),
    };
    expect(await service.locateContact("u2", ["b1", "b2"])).toMatchObject({
      bookUrl: "b2",
      url: "b20.vcf",
      etag: '"e"',
    });
  });

  it("locateContact fails as CONTACT_NOT_FOUND when no book holds the UID", async () => {
    const { ErrorCode } = await import("@miguelarios/pim-core");
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = { fetchVCards: perBook({ b1: [mkVCard("u1", "A")] }) };
    await expect(service.locateContact("nope", ["b1", "b2"])).rejects.toMatchObject({
      code: ErrorCode.CONTACT_NOT_FOUND,
    });
  });

  it("locateContact names books by the label it was given", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: perBook({ b1: [mkVCard("u1", "A")], b2: [mkVCard("u1", "A")] }),
    };
    await expect(
      service.locateContact("u1", [
        { url: "b1", label: "Personal" },
        { url: "b2", label: "Work" },
      ]),
    ).rejects.toThrow(/Personal, Work/);
  });

  it("locateContact refuses to guess when two books hold the same UID", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    (service as any).client = {
      fetchVCards: perBook({ b1: [mkVCard("u1", "A")], b2: [mkVCard("u1", "A")] }),
    };
    const { ErrorCode } = await import("@miguelarios/pim-core");
    await expect(service.locateContact("u1", ["b1", "b2"])).rejects.toMatchObject({
      code: ErrorCode.CONTACT_CONFLICT,
      message: expect.stringMatching(/b1.*b2/),
    });
  });

  it("updateContact and deleteContact reuse a located vCard instead of re-reading the book", async () => {
    const service = new CardDavService({ url: "x", username: "u", password: "p" }, WHOLE_BOOK);
    const fetchVCards = vi.fn();
    const updateVCard = vi.fn().mockResolvedValue({ ok: true });
    const deleteVCard = vi.fn().mockResolvedValue({ ok: true });
    (service as any).client = { fetchVCards, updateVCard, deleteVCard };
    const located = { bookUrl: "b2", url: "b2/u1.vcf", etag: '"e1"', data: mkVCard("u1", "A") };

    await service.updateContact("b2", "u1", { note: "n" }, { located });
    await service.deleteContact("b2", "u1", { located });

    expect(fetchVCards).not.toHaveBeenCalled();
    expect(updateVCard.mock.calls[0][0].vCard).toMatchObject({ url: "b2/u1.vcf", etag: '"e1"' });
    expect(deleteVCard.mock.calls[0][0].vCard).toMatchObject({ url: "b2/u1.vcf", etag: '"e1"' });
  });
});
