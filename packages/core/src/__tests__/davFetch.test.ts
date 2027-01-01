import { type Server, createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { davFetch } from "../davFetch.js";

/** What the server does with the nth request (from 0), and with its socket. */
type Answer = (n: number, socket: Socket, respond: () => void) => void;

let server: Server;

async function serve(answer: Answer = (_n, _socket, respond) => respond()) {
  const seen = { connections: 0, requests: [] as string[] };
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const n = seen.requests.push(`${req.method} ${body}`) - 1;
      answer(n, req.socket, () => res.end("answer"));
    });
  });
  server.on("connection", () => seen.connections++);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen };
}

const send = async (url: string, method: string, body = "<query/>") =>
  (await davFetch(url, { method, body })).text();

/** Gives the client the turn it needs to take its connection back. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("davFetch", () => {
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("sends queries over the connection that is already open", async () => {
    const { url, seen } = await serve();
    for (const method of ["PROPFIND", "REPORT", "REPORT", "PUT", "REPORT"]) {
      expect(await send(url, method)).toBe("answer");
      await pause();
    }
    expect(seen.requests).toHaveLength(5);
    expect(seen.connections).toBe(1);
  });

  it("repeats a query once when the kept connection was closed under it", async () => {
    const { url, seen } = await serve((n, socket, respond) =>
      n === 1 ? socket.destroy() : respond(),
    );
    await send(url, "PROPFIND");
    await pause();
    expect(await send(url, "REPORT")).toBe("answer");
    expect(seen.requests).toEqual(["PROPFIND <query/>", "REPORT <query/>", "REPORT <query/>"]);
  });

  it("gives up when the second connection is closed as well", async () => {
    const { url, seen } = await serve((n, socket, respond) =>
      n > 0 ? socket.destroy() : respond(),
    );
    await send(url, "PROPFIND");
    await pause();
    await expect(send(url, "REPORT")).rejects.toThrow("fetch failed");
    expect(seen.requests).toHaveLength(3);
  });

  it("does not repeat a query that the server dropped after a silence", async () => {
    const { url, seen } = await serve((n, socket, respond) =>
      n === 1 ? setTimeout(() => socket.destroy(), 2100) : respond(),
    );
    await send(url, "PROPFIND");
    await pause();
    await expect(send(url, "REPORT")).rejects.toThrow("fetch failed");
    expect(seen.requests).toHaveLength(2);
  });

  it.each(["PUT", "DELETE", "MOVE", "PROPPATCH", "MKCOL", "POST"])(
    "never repeats a %s",
    async (method) => {
      const { url, seen } = await serve((n, socket, respond) =>
        n === 1 ? socket.destroy() : respond(),
      );
      await send(url, "PROPFIND");
      await pause();
      await expect(send(url, method)).rejects.toThrow("fetch failed");
      expect(seen.requests).toHaveLength(2);
    },
  );
});
