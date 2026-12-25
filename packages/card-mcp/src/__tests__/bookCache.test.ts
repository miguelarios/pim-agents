import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardDavService } from "../services/CardDavService.js";
import { BookCache, type ReadCard } from "../services/bookCache.js";

const HOME = "https://dav.example.com/books/";
const BOOK = `${HOME}contacts/`;

const vcard = (uid: string, name: string, extra = "") =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\n${extra}END:VCARD\r\n`;

/**
 * An address book server behind tsdav's client methods. It answers a multiget
 * in path order whatever order was asked for, unlike its listing, which is in
 * the order cards were added.
 */
function fakeServer() {
  const cards = new Map<string, { etag: string; data: string }>();
  let revision = 1;
  let etags = 0;
  const state = { frozen: false, syncToken: true, slug: "contacts" };
  const path = (name: string) => `/books/${state.slug}/${name}.vcf`;
  const props = () => ({
    ...(state.syncToken ? { syncToken: `sync/${revision}` } : {}),
    getctag: revision,
  });
  const inPathOrder = (paths: string[]) => [...paths].sort();
  const server = {
    state,
    cards,
    put(name: string, data: string) {
      etags++;
      cards.set(path(name), { etag: `"e${etags}"`, data });
      if (!state.frozen) revision++;
    },
    remove(name: string) {
      cards.delete(path(name));
      if (!state.frozen) revision++;
    },
    client: {
      account: { homeUrl: HOME },
      fetchAddressBooks: vi.fn(async () => [
        {
          displayName: "Contacts",
          url: `${HOME}${state.slug}/`,
          ctag: String(props().getctag),
          syncToken: props().syncToken,
        },
      ]),
      propfind: vi.fn(async (): Promise<any[]> => [{ ok: true, props: props() }]),
      addressBookQuery: vi.fn(
        async (_params: any): Promise<any[]> =>
          [...cards].map(([href, c]) => ({ href, props: { getetag: c.etag } })),
      ),
      addressBookMultiGet: vi.fn(
        async ({ objectUrls }: any): Promise<any[]> =>
          inPathOrder(objectUrls).map((href) => ({
            href,
            props: { getetag: cards.get(href)?.etag },
          })),
      ),
      fetchVCards: vi.fn(
        async ({ objectUrls }: any): Promise<any[]> =>
          inPathOrder(objectUrls ?? [...cards.keys()]).map((href) => {
            const card = cards.get(href);
            if (!card) throw new Error("Collection query failed: 404 Not Found. ");
            return { url: `https://dav.example.com${href}`, ...card };
          }),
      ),
      createVCard: vi.fn(async ({ filename, vCardString }: any) => {
        server.put(filename.replace(".vcf", ""), vCardString);
        return { ok: true };
      }),
      updateVCard: vi.fn(async ({ vCard }: any) => {
        const name = vCard.url.split("/").pop().replace(".vcf", "");
        if (cards.get(path(name))?.etag !== vCard.etag) return { ok: false, status: 412 };
        server.put(name, vCard.data);
        return { ok: true };
      }),
      deleteObject: vi.fn(async () => ({ ok: true, status: 204 })),
    },
  };
  return server;
}

describe("whole-book cache", () => {
  let server: ReturnType<typeof fakeServer>;
  let service: CardDavService;

  const connect = (opts = {}) => {
    const s = new CardDavService({ url: HOME, username: "u", password: "p" }, opts);
    (s as any).client = server.client;
    return s;
  };
  const names = async () => (await service.fetchContacts(BOOK)).map((c) => c.fullName);
  /** What a service that never cached anything answers right now. */
  const uncached = () => connect({ bookCache: false }).fetchContacts(BOOK);
  const fullReads = () =>
    server.client.fetchVCards.mock.calls.filter(([params]) => !params.objectUrls).length;

  beforeEach(() => {
    server = fakeServer();
    for (const n of ["d", "a", "c", "b", "e"]) server.put(n, vcard(n, `Name ${n}`));
    service = connect();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for the marker, and reads no cards, while the book is unchanged", async () => {
    const first = await service.fetchContacts(BOOK);
    const second = await service.fetchContacts(BOOK);
    expect(second).toEqual(first);
    expect(server.client.propfind).toHaveBeenCalledTimes(2);
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(1);
  });

  it("does not ask again when the caller listed the book in the same call", async () => {
    const [listed] = await service.listAddressBooks();
    await service.fetchContacts(BOOK, { listed });
    await service.fetchContacts(BOOK, { listed });
    expect(server.client.propfind).not.toHaveBeenCalled();
    expect(server.client.fetchVCards).toHaveBeenCalledTimes(1);
  });

  it("hands out contacts a caller can change without changing the next answer", async () => {
    await names();
    const [contact] = await service.fetchContacts(BOOK);
    contact.fullName = "Changed";
    contact.emails.push({ value: "x@example.com" });
    expect(await service.fetchContacts(BOOK)).toEqual(await uncached());
  });

  it.each([
    ["edits", () => server.put("c", vcard("c", "Renamed"))],
    ["additions", () => server.put("bb", vcard("bb", "New"))],
    ["deletions", () => server.remove("a")],
    [
      "a card deleted and created again",
      () => {
        server.remove("d");
        server.put("d", vcard("d", "Again"));
      },
    ],
  ])("shows another client's %s, in the order an uncached read has", async (_, change) => {
    await names();
    change();
    expect(await service.fetchContacts(BOOK)).toEqual(await uncached());
    // One whole read each for the first fill and the uncached comparison.
    expect(fullReads()).toBe(2);
  });

  it("reads only the changed card's body", async () => {
    await names();
    server.put("c", vcard("c", "Renamed"));
    await names();
    expect(server.client.fetchVCards.mock.calls[1][0].objectUrls).toEqual([
      "/books/contacts/c.vcf",
    ]);
  });

  it("rereads the whole book when most of it changed", async () => {
    await names();
    for (const n of ["a", "b", "c"]) server.put(n, vcard(n, `Other ${n}`));
    expect(await names()).toEqual(["Other a", "Other b", "Other c", "Name d", "Name e"]);
    expect(fullReads()).toBe(2);
  });

  it("empties with the book", async () => {
    await names();
    for (const n of ["a", "b", "c", "d", "e"]) server.remove(n);
    expect(await names()).toEqual([]);
  });

  it.each(["addressBookQuery", "addressBookMultiGet"] as const)(
    "falls back to a whole read when the server refuses %s",
    async (method) => {
      await names();
      server.put("c", vcard("c", "Renamed"));
      server.client[method].mockRejectedValueOnce(
        new Error("Collection query failed: 507 Insufficient Storage. "),
      );
      expect(await names()).toContain("Renamed");
      expect(fullReads()).toBe(2);
    },
  );

  it("reports a connection lost during a refresh, and still sees the change after it", async () => {
    await names();
    server.put("c", vcard("c", "Renamed"));
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    server.client.addressBookMultiGet.mockRejectedValueOnce(reset);
    await expect(names()).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
    expect(await service.fetchContacts(BOOK)).toEqual(await uncached());
  });

  it("keeps nothing from a first read that failed", async () => {
    server.client.fetchVCards.mockRejectedValueOnce(
      new Error("VCard fetch failed: incomplete response"),
    );
    await expect(names()).rejects.toThrow(/incomplete/);
    expect(await names()).toHaveLength(5);
    expect(fullReads()).toBe(2);
  });

  it("shares one first read between parallel calls", async () => {
    const all = await Promise.all([names(), names(), names()]);
    expect(all[1]).toEqual(all[0]);
    expect(all[2]).toEqual(all[0]);
    expect(fullReads()).toBe(1);
  });

  it("does not give a call that saw a newer marker the older read it waited for", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = server.client.fetchVCards.getMockImplementation() as any;
    server.client.fetchVCards.mockImplementationOnce(async (params: any) => {
      const result = await read(params);
      await gate;
      return result;
    });
    const before = names();
    await vi.waitFor(() => expect(server.client.fetchVCards).toHaveBeenCalled());
    server.put("c", vcard("c", "Renamed"));
    const after = names();
    release();
    expect(await before).not.toContain("Renamed");
    expect(await after).toContain("Renamed");
  });

  it("lets calls that waited for a failed read go ahead on their own, at once", async () => {
    let fail = (_: Error) => {};
    server.client.fetchVCards.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const calls = [names(), names(), names()];
    await vi.waitFor(() => expect(server.client.fetchVCards).toHaveBeenCalled());
    fail(new Error("VCard fetch failed: incomplete response"));
    const [first, ...rest] = await Promise.allSettled(calls);
    expect(first.status).toBe("rejected");
    expect(rest.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  });

  it("stops waiting for a read that hangs, and starts afresh for later calls", async () => {
    vi.useFakeTimers();
    try {
      server.client.fetchVCards.mockImplementationOnce(() => new Promise(() => {}));
      void names();
      await vi.advanceTimersByTimeAsync(1_000);
      const joined = names();
      await vi.advanceTimersByTimeAsync(3_900);
      expect(server.client.fetchVCards).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      expect((await joined).length).toBeGreaterThan(0);
      const reads = server.client.fetchVCards.mock.calls.length;
      await names(); // replaces the stuck read, so it is kept
      await names();
      expect(server.client.fetchVCards).toHaveBeenCalledTimes(reads + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cache a book without a sync-token, whatever its ctag says", async () => {
    server.state.syncToken = false;
    await names();
    server.state.frozen = true;
    server.put("c", vcard("c", "Renamed"));
    expect(await names()).toContain("Renamed");
  });

  it.each(["z-server-generated--system", "z-app-generated--contactsinteraction--recent"])(
    "does not cache Nextcloud's %s",
    async (slug) => {
      server.state.slug = slug;
      await service.fetchContacts(`${HOME}${slug}/`);
      await service.fetchContacts(`${HOME}${slug}/`);
      expect(fullReads()).toBe(2);
    },
  );

  it("sees its own writes even if the marker never moves, and stops trusting it", async () => {
    server.state.frozen = true;
    await names();
    await service.updateContact(BOOK, "c", { fullName: "Mine" }, {});
    expect(await names()).toContain("Mine");
    server.put("a", vcard("a", "Theirs"));
    expect(await names()).toContain("Theirs");
  });

  it("compares etags after a while even if the marker never moved", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    server.state.frozen = true;
    await names();
    server.put("a", vcard("a", "Theirs"));
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    expect(await names()).toContain("Theirs");
  });

  it("keeps trusting a marker that moved while the etags were being compared", async () => {
    await names();
    await service.updateContact(BOOK, "c", { fullName: "Mine" }, {});
    const [listed] = await service.listAddressBooks();
    await service.fetchContacts(BOOK, { listed });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    server.put("a", vcard("a", "Theirs"));
    expect(await service.fetchContacts(BOOK, { listed })).toEqual(await uncached());
    const reads = fullReads();
    await names();
    await names();
    expect(fullReads()).toBe(reads);
  });

  it("merges an update into the card the server holds now, not the cached one", async () => {
    server.put("c", vcard("c", "Name c", "PHOTO;ENCODING=b;TYPE=JPEG:AAAA\r\nX-CUSTOM:one\r\n"));
    await names();
    server.put("c", vcard("c", "Name c", "PHOTO;ENCODING=b;TYPE=JPEG:BBBB\r\nX-CUSTOM:two\r\n"));
    await service.updateContact(BOOK, "c", { title: "Boss" });
    const { data } = server.cards.get("/books/contacts/c.vcf") as { data: string };
    for (const part of ["BBBB", "X-CUSTOM:two", "TITLE:Boss"]) expect(data).toContain(part);
  });

  it("never answers a full-detail read from the cache", async () => {
    server.put("c", vcard("c", "Name c", "X-CUSTOM:one\r\n"));
    await names();
    const full = await service.fetchContacts(BOOK, { detailLevel: "full" });
    expect(full.find((c) => c.uid === "c")?.otherProperties).toHaveLength(1);
  });

  it("forgets a book that was deleted or is no longer listed", async () => {
    await names();
    server.state.slug = "elsewhere";
    await service.listAddressBooks();
    server.state.slug = "contacts";
    await names();
    expect(fullReads()).toBe(2);
    await service.deleteAddressBook(BOOK);
    await names();
    expect(fullReads()).toBe(3);
  });

  it("does nothing when turned off", async () => {
    service = connect({ bookCache: false });
    await names();
    await names();
    expect(server.client.propfind).not.toHaveBeenCalled();
    expect(fullReads()).toBe(2);
  });
});

describe("BookCache size limit", () => {
  const card = (url: string, chars: number): ReadCard => ({
    url,
    etag: '"e"',
    contact: { uid: url, fullName: "x".repeat(chars) } as any,
  });
  const cacheOf = (sizes: Record<string, number>, maxBytes: number) => {
    const book = vi.fn(async (url: string) => [card(`${url}1.vcf`, sizes[url])]);
    const never = vi.fn(async () => undefined);
    const cache = new BookCache(
      { version: never, etags: never, order: never, cards: never, book },
      maxBytes,
    );
    return { cache, book };
  };

  it("does not keep a book over the limit, and still answers", async () => {
    const { cache, book } = cacheOf({ "/big/": 10_000 }, 10_000);
    expect(await cache.contacts("/big/", "v1")).toHaveLength(1);
    expect(await cache.contacts("/big/", "v1")).toHaveLength(1);
    expect(book).toHaveBeenCalledTimes(2);
  });

  it("drops the least recently used book first", async () => {
    const { cache, book } = cacheOf({ "/a/": 1000, "/b/": 1000, "/c/": 1000 }, 6000);
    await cache.contacts("/a/", "v1");
    await cache.contacts("/b/", "v1");
    await cache.contacts("/a/", "v1");
    await cache.contacts("/c/", "v1");
    book.mockClear();
    await cache.contacts("/a/", "v1");
    expect(book).not.toHaveBeenCalled();
    await cache.contacts("/b/", "v1");
    expect(book).toHaveBeenCalledTimes(1);
  });
});
