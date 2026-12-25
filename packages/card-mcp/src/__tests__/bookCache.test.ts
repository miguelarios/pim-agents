import { beforeEach, describe, expect, it, vi } from "vitest";
import { CardDavService } from "../services/CardDavService.js";
import { BookCache, type CardVersion } from "../services/bookCache.js";

const HOME = "https://dav.example.com/books/";
const BOOK = `${HOME}contacts/`;

const vcard = (uid: string, name: string, extra = "") =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\n${extra}END:VCARD\r\n`;

/**
 * An address book server behind tsdav's client methods. Its etags follow the
 * content, as sabre's and Nextcloud's do, and its listing comes in another order
 * than its cards.
 */
function fakeServer(slug = "contacts") {
  const cards = new Map<string, string>();
  const etag = (data: string) => `"${Buffer.from(data).toString("base64")}"`;
  const path = (name: string) => `/books/${slug}/${name}.vcf`;
  const client = {
    propfind: vi.fn(
      async (_params: any): Promise<any[]> => [
        { href: `/books/${slug}/`, props: {} },
        ...[...cards]
          .reverse()
          .map(([href, data]) => ({ href, ok: true, props: { getetag: etag(data) } })),
      ],
    ),
    fetchVCards: vi.fn(
      async (_params: any): Promise<any[]> =>
        [...cards].map(([href, data]) => ({
          url: `https://dav.example.com${href}`,
          etag: etag(data),
          data,
        })),
    ),
  };
  return {
    client,
    put: (name: string, data: string) => cards.set(path(name), data),
    remove: (name: string) => cards.delete(path(name)),
    clear: () => cards.clear(),
  };
}

function serviceFor(server: { client: object }, opts = {}) {
  const service = new CardDavService(
    { url: HOME, username: "u", password: "p" },
    { serverSearch: false, ...opts },
  );
  (service as any).client = server.client;
  return service;
}

const names = async (service: CardDavService, url = BOOK) =>
  (await service.fetchContacts(url)).map((c) => c.fullName);

describe("fetchContacts with kept books", () => {
  let server: ReturnType<typeof fakeServer>;
  let service: CardDavService;

  beforeEach(() => {
    server = fakeServer();
    server.put("a", vcard("a", "Ana"));
    server.put("b", vcard("b", "Ben", "X-CUSTOM:kept out of summaries\r\n"));
    service = serviceFor(server);
  });

  it("sends no extra request on the first read", async () => {
    expect(await names(service)).toEqual(["Ana", "Ben"]);
    expect(server.client.propfind).not.toHaveBeenCalled();
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(1);
  });

  it("asks for the etags and reads no cards while nothing changed", async () => {
    const first = await service.fetchContacts(BOOK);
    expect(await service.fetchContacts(BOOK)).toEqual(first);
    expect(await service.fetchContacts(BOOK.slice(0, -1))).toEqual(first);
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(1);
    expect(server.client.propfind).toHaveBeenCalledTimes(2);
    expect(server.client.propfind).toHaveBeenCalledWith({
      url: BOOK,
      props: { "d:getetag": {} },
      depth: "1",
    });
  });

  it.each([
    ["edited", () => server.put("a", vcard("a", "Anna")), ["Anna", "Ben"]],
    ["added", () => server.put("c", vcard("c", "Cy")), ["Ana", "Ben", "Cy"]],
    ["removed", () => server.remove("a"), ["Ben"]],
    [
      "replaced by the same card at another address",
      () => {
        server.remove("b");
        server.put("b2", vcard("b", "Ben"));
      },
      ["Ana", "Ben"],
    ],
    [
      "swapped with another",
      () => {
        server.put("a", vcard("b", "Ben"));
        server.put("b", vcard("a", "Ana"));
      },
      ["Ben", "Ana"],
    ],
  ])("reads the book again when a card was %s", async (_what, change, expected) => {
    await names(service);
    change();
    expect(await names(service)).toEqual(expected);
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(2);
    // And the new state is the one kept.
    expect(await names(service)).toEqual(expected);
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(2);
  });

  it("sees that a book was deleted and made again at the same address", async () => {
    await names(service);
    server.clear();
    server.put("z", vcard("z", "Zoe"));
    expect(await names(service)).toEqual(["Zoe"]);
  });

  it("does not file a change made during the read under the older version", async () => {
    // The body is read before the edit and the answer arrives after it.
    const before = await server.client.fetchVCards({});
    server.client.fetchVCards.mockImplementationOnce(async () => {
      server.put("a", vcard("a", "Anna"));
      return before;
    });
    expect(await names(service)).toEqual(["Ana", "Ben"]);
    expect(await names(service)).toEqual(["Anna", "Ben"]);
  });

  it("reads the book when the listing is refused, and reports what that says", async () => {
    await names(service);
    server.client.propfind.mockResolvedValue([{ href: "/books/contacts/", ok: false }]);
    expect(await names(service)).toEqual(["Ana", "Ben"]);
    server.client.fetchVCards.mockRejectedValue(new Error("Collection query failed: 404"));
    await expect(service.fetchContacts(BOOK)).rejects.toThrow(/404/);
  });

  it("does not take a refused listing for a book that is still empty", async () => {
    server.clear();
    expect(await names(service)).toEqual([]);
    server.client.fetchVCards.mockRejectedValue(new Error("Collection query failed: 404"));
    await expect(service.fetchContacts(BOOK)).rejects.toThrow(/404/);
  });

  it("reports a lost connection rather than answering from memory", async () => {
    await names(service);
    server.client.propfind.mockRejectedValueOnce(new Error("read ECONNRESET"));
    await expect(service.fetchContacts(BOOK)).rejects.toThrow(/ECONNRESET/);
    expect(await names(service)).toEqual(["Ana", "Ben"]);
  });

  it("keeps nothing from a read that failed", async () => {
    server.client.fetchVCards.mockRejectedValueOnce(new Error("read ECONNRESET"));
    await expect(service.fetchContacts(BOOK)).rejects.toThrow(/ECONNRESET/);
    await names(service);
    expect(server.client.propfind).not.toHaveBeenCalled();
  });

  it("does not make a call wait for another call's hung read", async () => {
    server.client.fetchVCards.mockReturnValueOnce(new Promise(() => {}));
    void service.fetchContacts(BOOK);
    expect(await names(service)).toEqual(["Ana", "Ben"]);
    // The same once the book is kept and it is the listing that hangs.
    server.client.propfind.mockReturnValueOnce(new Promise(() => {}));
    void service.fetchContacts(BOOK);
    expect(await names(service)).toEqual(["Ana", "Ben"]);
  });

  it("hands out contacts a caller can change without changing the next answer", async () => {
    for (let i = 0; i < 3; i++) {
      const [first] = await service.fetchContacts(BOOK);
      expect(first.fullName).toBe("Ana");
      first.fullName = "changed by the caller";
    }
  });

  it("never answers a full-detail read from memory", async () => {
    await names(service);
    const full = await service.fetchContacts(BOOK, { detailLevel: "full" });
    expect(full[1].otherProperties).not.toEqual([]);
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(2);
    expect((await service.fetchContacts(BOOK))[1].otherProperties).toEqual([]);
  });

  it("rereads the books Nextcloud generates every time", async () => {
    const slug = "z-server-generated--system";
    const generated = fakeServer(slug);
    generated.put("a", vcard("a", "Ana"));
    const other = serviceFor(generated);
    await names(other, `${HOME}${slug}/`);
    await names(other, `${HOME}${slug}/`);
    expect(generated.client.fetchVCards).toHaveBeenCalledTimes(2);
    expect(generated.client.propfind).not.toHaveBeenCalled();
  });

  it("does nothing when turned off", async () => {
    const off = serviceFor(server, { bookCache: false });
    await names(off);
    await names(off);
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(2);
    expect(server.client.propfind).not.toHaveBeenCalled();
  });
});

describe("BookCache", () => {
  const cards = (etag: unknown = '"1"'): CardVersion[] => [{ path: "/b/a.vcf", etag }];
  const contacts = (length = 1) => [{ uid: "a", fullName: "x".repeat(length) }] as any;

  it.each([null, 'W/"1"', 1, "1"])("keeps nothing for the etag %s", (etag) => {
    const cache = new BookCache();
    cache.keep("/b", cards(etag), contacts());
    expect(cache.has("/b")).toBe(false);
  });

  it("does not match a card that lost its etag", () => {
    const cache = new BookCache();
    cache.keep("/b", cards(), contacts());
    expect(cache.get("/b", cards())).toEqual(contacts());
    expect(cache.get("/b", cards(undefined).concat(cards()))).toBeUndefined();
    expect(cache.get("/b", [{ path: "/b/a.vcf", etag: undefined }])).toBeUndefined();
  });

  it("stays under its limit, dropping the book read longest ago", () => {
    const cache = new BookCache(1000);
    cache.keep("/one", cards(), contacts(400));
    cache.keep("/two", cards(), contacts(400));
    cache.keep("/three", cards(), contacts(400));
    expect(["/one", "/two", "/three"].map((b) => cache.has(b))).toEqual([false, true, true]);
    cache.keep("/huge", cards(), contacts(1001));
    expect(["/two", "/three", "/huge"].map((b) => cache.has(b))).toEqual([true, true, false]);
  });

  it("forgets a book that can no longer be kept", () => {
    const cache = new BookCache();
    cache.keep("/b", cards(), contacts());
    cache.keep("/b", [], []);
    expect(cache.has("/b")).toBe(false);
  });
});
