import { ConnectionError, EmailError, ErrorCode, type PimError } from "@miguelarios/pim-core";
import type { ImapFlow } from "imapflow";
import { toImapError } from "./imapErrors.js";

/** How long to wait on the mail server, in milliseconds. */
export interface MailTimeouts {
  /** TCP connect plus the TLS handshake. */
  connectionTimeout: number;
  /** From there to the server's greeting. */
  greetingTimeout: number;
  /** Silence in both directions on an open connection, not the length of a call. */
  socketTimeout: number;
}

export interface ImapTimeouts extends MailTimeouts {
  /** `socketTimeout` on a connection that uploads a message. */
  uploadTimeout: number;
}

/**
 * imapflow waits 90 s to connect and 5 minutes on a silent connection.
 *
 * The silence limit has to outlast a server that is only busy: Dovecot reports
 * progress every 10 s during a long search, but others may say nothing until
 * they are done. It stays under the 60 s after which MCP clients give up on a
 * request by default, so the caller is told what happened.
 *
 * An upload gets longer: the last few megabytes sit in the operating system's
 * send buffer, which looks like silence, and take half a minute at 1 Mbit/s.
 */
export const IMAP_TIMEOUTS: ImapTimeouts = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 45_000,
  uploadTimeout: 120_000,
};

/** Codes imapflow rejects with once the connection is gone, whatever ended it. */
const CUT_OFF_CODES = new Set([
  "NoConnection",
  "EConnectionClosed",
  "ClosedAfterConnectTLS",
  "ClosedAfterConnectText",
]);

/** Commands that can be repeated after a cut without doing anything twice. */
const REPEATABLE = [
  "connect",
  "getMailboxLock",
  "list",
  "status",
  "search",
  "fetchOne",
  "messageDelete",
  "messageFlagsAdd",
  "messageFlagsRemove",
  "mailboxCreate",
  "mailboxRename",
  "mailboxDelete",
] as const;

/**
 * Commands that add a message, so repeating one that did go through duplicates
 * it. A move is one of them: a server can go on moving after the client is gone,
 * and a second move then copies messages the first has not removed yet.
 */
const ADDS_A_MESSAGE = ["append", "messageCopy", "messageMove"] as const;

/**
 * An error for a change that may have been made before the connection was lost.
 * It keeps the connection's code but is not retryable.
 */
export function outcomeUnknown(cause: PimError, what: string): EmailError {
  return new EmailError(`${what} Check before trying again. ${cause.message}`, cause.code);
}

/**
 * Makes a lost connection fail the call that was using it, and only that call.
 *
 * - imapflow emits `error` when a connection drops. With no listener Node
 *   treats that as uncaught and ends the process, every other call with it.
 * - Several imapflow commands catch the failure and resolve `false`, which
 *   reads as "no matches" or "the server refused". Here a falsy answer on a
 *   closed connection is an error instead.
 * - The others reject with "Connection not available", whatever happened. The
 *   reason from the `error` event replaces it.
 */
export function guardConnection(client: ImapFlow, socketTimeout: number): ImapFlow {
  let reason: PimError | undefined;
  client.on("error", (error: Error & { code?: string }) => {
    reason ??=
      error.code === "ETIMEOUT"
        ? new ConnectionError(
            `The mail server sent nothing for ${socketTimeout / 1000} s, so the connection was closed (ETIMEOUT)`,
            ErrorCode.CONNECTION_TIMEOUT,
          )
        : toImapError(error);
  });

  const explain = (error: unknown): unknown =>
    reason && CUT_OFF_CODES.has((error as { code?: string })?.code ?? "") ? reason : error;

  const methods = client as unknown as Record<string, (...args: unknown[]) => unknown>;
  const guard = (name: string, onFailure: (error: unknown) => unknown) => {
    const command = methods[name];
    methods[name] = async (...args) => {
      try {
        const result = await command.apply(client, args);
        // `connect` resolves with nothing; `usable` is only false after a close.
        if (!result && name !== "connect" && client.usable === false) {
          throw reason ?? new ConnectionError("The mail server closed the connection");
        }
        return result;
      } catch (error) {
        throw onFailure(explain(error));
      }
    };
  };
  for (const name of REPEATABLE) guard(name, (error) => error);
  for (const name of ADDS_A_MESSAGE) {
    guard(name, (error) => {
      const cause = toImapError(error);
      return cause instanceof ConnectionError
        ? outcomeUnknown(cause, "The connection was lost, so it may have been done anyway.")
        : error;
    });
  }

  const fetch = client.fetch;
  client.fetch = async function* (...args: Parameters<ImapFlow["fetch"]>) {
    try {
      yield* fetch.apply(client, args);
    } catch (error) {
      throw explain(error);
    }
  } as ImapFlow["fetch"];
  return client;
}
