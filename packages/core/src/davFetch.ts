/**
 * `fetch` for CalDAV and CardDAV, with one difference: a `REPORT` leaves its
 * connection open for the next request, as every other method does.
 *
 * Node's HTTP client (undici) closes the connection after a request that has a
 * body and a method it does not know to take one. `REPORT`, which every calendar
 * and contacts query is, is such a method, so each query paid for a new TCP and
 * TLS handshake. undici's own `reset: false` turns that off; `fetch` has no
 * option for it, so it is added on the way to the dispatcher `fetch` uses anyway.
 *
 * How long an unused connection is kept stays undici's choice: what the server's
 * `Keep-Alive` header says, else 4 seconds.
 */

/** Where undici keeps the dispatcher that `fetch` uses; set by the first `fetch`. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

interface Dispatcher {
  dispatch(options: object, handler: object): boolean;
}

/** A kept connection that the server had closed fails within a round trip. */
const STALE_WITHIN_MS = 2000;
const CLOSED_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

function isClosedConnection(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === "string" && CLOSED_CODES.has(code);
}

export const davFetch: typeof fetch = async (input, init) => {
  const dispatcher = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER] as
    | Dispatcher
    | undefined;
  // Without the dispatcher this is a plain fetch: slower, otherwise the same.
  if (init?.method !== "REPORT" || typeof dispatcher?.dispatch !== "function") {
    return fetch(input, init);
  }
  const keepOpen: Dispatcher = {
    dispatch: (options, handler) => dispatcher.dispatch({ ...options, reset: false }, handler),
  };
  const sentAt = performance.now();
  try {
    return await fetch(input, { ...init, dispatcher: keepOpen } as RequestInit);
  } catch (error) {
    // The server may close a kept connection just as it is used again. A REPORT
    // only reads, so it can be sent once more. Only when it failed at once: a
    // server that went silent first must not be waited for twice.
    if (!isClosedConnection(error) || performance.now() - sentAt > STALE_WITHIN_MS) throw error;
    return fetch(input, init);
  }
};
