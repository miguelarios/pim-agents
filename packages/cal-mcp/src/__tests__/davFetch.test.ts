import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { davFetch, listingFetch } from "../services/davFetch.js";

// Against a real server and Node's real fetch: a mock could not show whether a
// connection is kept, which rests on an undici option Node does not document.

let server: http.Server;
let url: string;
let sockets: Socket[];
let requests: string[];
let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeEach(async () => {
  sockets = [];
  requests = [];
  reply = (_req, res) => res.end("ok");
  server = http.createServer((req, res) => {
    requests.push(req.method ?? "");
    req.resume();
    req.on("end", () => reply(req, res));
  });
  server.on("connection", (socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function send(method: string, fetcher: typeof fetch = davFetch): Promise<string> {
  return (await fetcher(url, { method, body: "<x/>" })).text();
}

describe("davFetch", () => {
  it("sends REPORTs one after another over the same connection", async () => {
    for (let i = 0; i < 4; i++) {
      expect(await send("REPORT")).toBe("ok");
      // undici frees a connection just after the reply was read.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(sockets).toHaveLength(1);
  });

  it("sends a read once more when its connection was dropped", async () => {
    reply = (req, res) => (requests.length === 1 ? req.socket.destroy() : res.end("second"));
    expect(await send("REPORT")).toBe("second");
    expect(requests).toEqual(["REPORT", "REPORT"]);
  });

  it("gives up on a read that is dropped twice", async () => {
    reply = (req) => req.socket.destroy();
    await expect(send("PROPFIND")).rejects.toThrow("fetch failed");
    expect(requests).toEqual(["PROPFIND", "PROPFIND"]);
  });

  it.each(["PUT", "POST", "DELETE", "MOVE", "PROPPATCH", "MKCALENDAR"])(
    "never sends a %s twice",
    async (method) => {
      reply = (req) => req.socket.destroy();
      await expect(send(method)).rejects.toThrow("fetch failed");
      expect(requests).toEqual([method]);
    },
  );

  it("passes a write to fetch untouched", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const init = { method: "PUT", body: "x" };
    await davFetch(url, init);
    expect(fetchMock.mock.calls[0][1]).toBe(init);
  });

  it("falls back to plain fetch where Node's connection pool is not found", async () => {
    vi.resetModules();
    const lookup = vi.spyOn(Symbol, "for").mockReturnValue(Symbol("somewhere else"));
    const { davFetch: fresh } = await import("../services/davFetch.js");
    lookup.mockRestore();
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const init = { method: "REPORT", body: "x" };
    await fresh(url, init);
    expect(fetchMock.mock.calls[0][1]).toBe(init);
  });
});

describe("listingFetch", () => {
  it("answers tsdav's supported-report-set requests without asking the server", async () => {
    const res = await listingFetch()(url, {
      method: "PROPFIND",
      body: "<d:prop><d:supported-report-set/></d:prop>",
    });
    expect(res.ok).toBe(true);
    expect(await res.text()).toBe("");
    expect(requests).toEqual([]);
  });

  it("fails as a timeout when the server goes silent, and drops the connection", async () => {
    reply = () => {};
    await expect(send("PROPFIND", listingFetch(50))).rejects.toMatchObject({
      code: "CONNECTION_TIMEOUT",
      isRetryable: true,
    });
    await vi.waitFor(() => expect(sockets[0].destroyed).toBe(true));
    expect(requests).toEqual(["PROPFIND"]);
  });

  it("also covers a reply that stops half way", async () => {
    reply = (_req, res) => {
      res.write("<half");
    };
    await expect(send("PROPFIND", listingFetch(50))).rejects.toMatchObject({
      code: "CONNECTION_TIMEOUT",
    });
  });
});
