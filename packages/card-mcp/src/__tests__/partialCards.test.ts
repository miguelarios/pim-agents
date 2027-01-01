import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { davFetch } from "@miguelarios/pim-core";
import { DAVClient } from "tsdav";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CardDavService, type CardDavServiceOptions } from "../services/CardDavService.js";

/**
 * A CardDAV server for real requests by the real tsdav. Like sabre/dav and
 * Nextcloud it cuts cards down in a query and never in a multiget, and writes
 * a cut card out anew, with its own escaping of a URL.
 */
class FakeBook {
  cards = new Map<string, string>();
  requests: string[] = [];
  /** Answers a request with this status instead, when it returns one. */
  refuse: (body: string) => number | undefined = () => undefined;
  /** Whether a filter on a group's kind finds anything. */
  knowsKind = true;
  url = "";
  private server!: Server;

  put(uid: string, lines = "") {
    this.cards.set(`/book/${uid}.vcf`, `VERSION:3.0\r\nUID:${uid}\r\nFN:${uid}\r\n${lines}`);
  }

  async start() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        this.requests.push(`${req.method} ${describeRequest(body)}`);
        const status = this.refuse(body);
        if (status) return res.writeHead(status).end();
        res.writeHead(207, { "Content-Type": "application/xml" });
        res.end(
          `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">${this.answer(body)}</d:multistatus>`,
        );
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/book/`;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private answer(body: string): string {
    const hrefs = [...body.matchAll(/<d:href>([^<]*)</g)].map((m) => m[1]);
    const props = [...body.matchAll(/<card:prop name="([^"]*)"/g)].map((m) => m[1]);
    const multiget = body.includes("addressbook-multiget");
    return [...this.cards]
      .filter(([href]) => !multiget || hrefs.includes(href))
      .filter(
        ([, card]) => !body.includes(">group<") || (this.knowsKind && /KIND:group/.test(card)),
      )
      .map(([href, card]) => {
        const shown = multiget || props.length === 0 ? card : cutDown(card, props);
        const data = body.includes("address-data")
          ? `<card:address-data>BEGIN:VCARD\r\n${shown}END:VCARD\r\n</card:address-data>`
          : "";
        const etag = Buffer.from(card).toString("base64");
        return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>"${etag}"</d:getetag>${data}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      })
      .join("");
  }
}

function cutDown(card: string, props: string[]): string {
  return card
    .split("\r\n")
    .filter((line) =>
      props.includes(
        line
          .split(/[:;]/)[0]
          .replace(/^item\d+\./, "")
          .toUpperCase(),
      ),
    )
    .map((line) => `${/^URL/.test(line) ? line.replace(/[\\,]/g, "\\$&") : line}\r\n`)
    .join("");
}

function describeRequest(body: string): string {
  if (body.includes("propfind")) return "etags";
  if (body.includes("addressbook-multiget")) return `${body.split("<d:href>").length - 1} whole`;
  if (!body.includes("address-data")) return "query for etags";
  const what = body.includes("<card:prop ") ? "partial" : "whole";
  if (body.includes(">group<")) return `query for groups, ${what}`;
  return body.includes("text-match") ? `search, ${what}` : `all, ${what}`;
}

const PHOTO = `PHOTO;ENCODING=b:${"A".repeat(1000)}\r\n`;

describe("reading without photos", () => {
  let book: FakeBook;

  beforeEach(async () => {
    book = new FakeBook();
    await book.start();
  });
  afterEach(() => book.stop());

  /** Logged in already: discovery is tsdav's business, and needs a fuller server than this. */
  async function connected(opts: CardDavServiceOptions = {}) {
    const service = new CardDavService({ url: book.url, username: "u", password: "p" }, opts);
    const client = new DAVClient({ serverUrl: book.url, credentials: {}, fetch: davFetch });
    Object.assign(client, { authHeaders: {} });
    Object.assign(service, { client });
    return service;
  }

  const RICH =
    "N:Ada;Lovelace;;;\r\nitem1.EMAIL;type=pref:ada@x.io\r\nitem1.X-ABLabel:School\r\n" +
    "TEL;TYPE=cell:+1 555\r\nADR;TYPE=home:;;1 Main;Town;TX;1;USA\r\nORG:Acme;Eng\r\n" +
    "TITLE:Boss\r\nROLE:r\r\nNICKNAME:a\r\nBDAY:1990-01-02\r\nCATEGORIES:x,y\r\nNOTE:n\r\n" +
    "X-SOCIALPROFILE;type=twitter;x-user=ada:https://t.co/ada\r\nX-CUSTOM:1\r\n";

  it("reads a book in one request that leaves the photos out, with the same summaries", async () => {
    book.put("a", RICH + PHOTO);
    book.put("g", "X-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a\r\n");
    const partial = await (await connected()).fetchContacts(book.url);
    expect(book.requests).toEqual(["REPORT all, partial"]);
    const whole = await (await connected({ partialCards: false })).fetchContacts(book.url);
    expect(book.requests.slice(1)).toEqual(["REPORT query for etags", "REPORT 2 whole"]);
    expect(partial).toEqual(whole);
    expect(partial.map((c) => c.kind)).toEqual([undefined, "group"]);
  });

  it("keeps the book it read that way, and notices a change", async () => {
    book.put("a", PHOTO);
    const service = await connected();
    await service.fetchContacts(book.url);
    await service.fetchContacts(book.url);
    expect(book.requests).toEqual(["REPORT all, partial", "PROPFIND etags"]);
    book.put("b");
    expect(await service.fetchContacts(book.url)).toHaveLength(2);
    expect(book.requests.slice(2)).toEqual(["PROPFIND etags", "REPORT all, partial"]);
  });

  it("searches that way too", async () => {
    book.put("ada", PHOTO);
    expect(await (await connected()).searchContacts(book.url, "ada")).toHaveLength(1);
    expect(book.requests).toEqual(["REPORT search, partial"]);
  });

  it("reads whole cards for detailLevel full", async () => {
    book.put("ada", RICH + PHOTO);
    const service = await connected();
    const [listed] = await service.fetchContacts(book.url, { detailLevel: "full" });
    const [found] = await service.searchContacts(book.url, "ada", { detailLevel: "full" });
    expect(listed.otherProperties).toEqual(["X-CUSTOM:1"]);
    expect(found).toEqual(listed);
    expect(book.requests.join()).not.toContain("partial");
  });

  it("never hands a partial card to a write", async () => {
    book.put("ada", PHOTO);
    const service = await connected();
    await service.fetchContacts(book.url);
    const located = await service.locateContact("ada", [book.url]);
    const [entry] = await service.fetchBook(book.url);
    const named = await service.fetchNamed(book.url, ["ada"]);
    for (const data of [located.data, entry.located.data, named?.[0].located.data]) {
      expect(data).toContain("PHOTO");
    }
  });

  it("rereads the cards whose escaping the server changed", async () => {
    book.put("a", `URL:https://x.io/1\\,2\r\n${PHOTO}`);
    book.put("b", "URL:https://x.io/3\r\n");
    const contacts = await (await connected()).fetchContacts(book.url);
    expect(contacts.map((c) => c.urls[0].value)).toEqual(["https://x.io/1,2", "https://x.io/3"]);
    expect(book.requests).toEqual(["REPORT all, partial", "REPORT 1 whole"]);
  });

  it.each([
    ["UID:x;1", "UID:x\\;1"],
    ["X-SOCIALPROFILE;type=x;type=pref:u", "X-SOCIALPROFILE;TYPE=x,pref:u"],
  ])("rereads a card with %s, which comes back as %s", async (_stored, rewritten) => {
    book.put("a", `${rewritten}\r\n`);
    await (await connected()).fetchContacts(book.url);
    expect(book.requests).toEqual(["REPORT all, partial", "REPORT 1 whole"]);
  });

  it("asks for whole cards from then on when the server refuses partial ones, and still searches", async () => {
    book.put("ada", PHOTO);
    book.refuse = (body) => (body.includes("<card:prop ") ? 400 : undefined);
    const service = await connected({ bookCache: false });
    expect(await service.fetchContacts(book.url)).toHaveLength(1);
    expect(book.requests).toEqual([
      "REPORT all, partial",
      "REPORT query for etags",
      "REPORT 1 whole",
    ]);
    expect(await service.searchContacts(book.url, "ada")).toHaveLength(1);
    expect(book.requests.slice(3)).toEqual(["REPORT search, whole"]);
  });

  it("asks for partial cards again after a failure that will pass", async () => {
    book.put("ada");
    const service = await connected({ bookCache: false });
    book.refuse = () => 503;
    await expect(service.fetchContacts(book.url)).rejects.toThrow("503");
    book.refuse = () => undefined;
    book.requests = [];
    await service.fetchContacts(book.url);
    expect(book.requests).toEqual(["REPORT all, partial"]);
  });

  describe("fetchGroups", () => {
    beforeEach(() => {
      book.put("ada", PHOTO);
      book.put("club", "X-ADDRESSBOOKSERVER-KIND:group\r\n");
      book.put("team", "KIND:group\r\nMEMBER:urn:uuid:ada\r\n");
    });
    const names = async (service: CardDavService) =>
      (await service.fetchGroups(book.url)).map((g) => g.uid);

    it("downloads only the groups, of both kinds", async () => {
      expect(await names(await connected())).toEqual(["club", "team"]);
      expect(book.requests).toEqual(["REPORT query for groups, partial"]);
    });

    it("uses a book that was read before and did not change", async () => {
      const service = await connected();
      await service.fetchContacts(book.url);
      expect(await names(service)).toEqual(["club", "team"]);
      expect(book.requests.slice(1)).toEqual(["PROPFIND etags"]);
    });

    it("checks an empty answer against the book, as the server may not know the filter", async () => {
      book.knowsKind = false;
      const service = await connected();
      expect(await names(service)).toEqual(["club", "team"]);
      expect(book.requests).toEqual(["REPORT query for groups, partial", "REPORT all, partial"]);
    });

    it("believes an empty answer once the server has found a group", async () => {
      const service = await connected();
      await names(service);
      book.cards.delete("/book/club.vcf");
      book.cards.delete("/book/team.vcf");
      book.requests = [];
      expect(await names(service)).toEqual([]);
      expect(book.requests).toEqual(["REPORT query for groups, partial"]);
    });

    it("still searches and leaves photos out on a server that refuses the filter", async () => {
      book.refuse = (body) => (body.includes(">group<") ? 403 : undefined);
      const service = await connected({ bookCache: false });
      expect(await names(service)).toEqual(["club", "team"]);
      expect(await names(service)).toEqual(["club", "team"]);
      await service.searchContacts(book.url, "ada");
      expect(book.requests).toEqual([
        "REPORT query for groups, partial",
        "REPORT all, partial",
        "REPORT all, partial",
        "REPORT search, partial",
      ]);
    });

    it("reads the book when server search is off", async () => {
      expect(await names(await connected({ serverSearch: false }))).toEqual(["club", "team"]);
      expect(book.requests).toEqual(["REPORT query for etags", "REPORT 3 whole"]);
    });
  });
});
