import { ConnectionError, ErrorCode } from "@miguelarios/pim-core";

/** Reads by RFC 9110 (safe) as this server uses them: sending one twice changes nothing. */
const READS = new Set(["GET", "PROPFIND", "REPORT"]);
/** How a connection the server dropped between two requests shows up on the second. */
const DROPPED = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);
/** Such a drop shows within a round trip. Later, it is a request the server gave up on. */
const DROPPED_WITHIN_MS = 5_000;
/**
 * How long a calendar listing may take. A server that goes silent on an open
 * connection would otherwise hold a call for undici's 300 s; a connection it
 * never accepts already fails after 10 s. For the listing only: a REPORT has
 * been seen to take 107 s legitimately (see urlCache.ts).
 */
const LISTING_DEADLINE_MS = 30_000;

/** Where Node's fetch keeps the connection pool it uses, also when that is a proxy agent. */
const NODE_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

interface Dispatcher {
  dispatch(options: object, handler: unknown): boolean;
}

/**
 * Node's own connection pool, told to keep connections open. undici closes the
 * connection after a request whose method is not on its own list, REPORT
 * among them, so each REPORT cost the next request a TCP and TLS handshake.
 * `reset: false` is undici's documented option for that, and fetch has no
 * other way to pass it. Going through Node's pool keeps its idle timeout (4 s)
 * and any proxy setting, and needs no second copy of undici (19 MB of memory).
 */
const keepOpen: Dispatcher = {
  dispatch: (options, handler) =>
    (globalThis as unknown as Record<symbol, Dispatcher>)[NODE_DISPATCHER].dispatch(
      { ...options, reset: false },
      handler,
    ),
};

function wasDropped(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && DROPPED.has(code);
}

/**
 * `fetch` for reads: the connection stays open for the next request, and a
 * read that met a connection the server had just dropped is sent once more.
 * Anything else is passed to `fetch` untouched, and never sent twice.
 */
export const davFetch: typeof fetch = async (input, init) => {
  if (!READS.has(init?.method ?? "GET")) return globalThis.fetch(input, init);
  // A runtime without that pool gets plain fetch: same answers, more handshakes.
  const send = () =>
    globalThis.fetch(
      input,
      NODE_DISPATCHER in globalThis ? ({ ...init, dispatcher: keepOpen } as RequestInit) : init,
    );
  const started = performance.now();
  try {
    return await send();
  } catch (error) {
    if (!wasDropped(error) || performance.now() - started > DROPPED_WITHIN_MS) throw error;
    return send();
  }
};

/**
 * `davFetch` for tsdav's `fetchCalendars`, which follows the listing with one
 * request per calendar for its supported reports. Nothing here reads those, so
 * they are answered empty without asking the server.
 */
export function listingFetch(deadlineMs = LISTING_DEADLINE_MS): typeof fetch {
  return async (input, init) => {
    if (typeof init?.body === "string" && init.body.includes("supported-report-set")) {
      return new Response(null, { status: 200 });
    }
    // Aborting, rather than no longer waiting, also takes the dead connection
    // out of the pool, so the next call does not pick it up again.
    const abort = new AbortController();
    setTimeout(() => {
      abort.abort(
        new ConnectionError(
          `The server did not answer within ${deadlineMs / 1000} s`,
          ErrorCode.CONNECTION_TIMEOUT,
        ),
      );
    }, deadlineMs).unref();
    return davFetch(input, { ...init, signal: abort.signal });
  };
}
