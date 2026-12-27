/**
 * Valibot output schemas for the email tools. These drive the `outputSchema`
 * advertised in `tools/list` and validate `structuredContent` before it leaves
 * the server.
 *
 * They mirror `EmailSummary`, `EmailFull`, `FolderInfo` and `AttachmentData`
 * from `../services/ImapService.js`.
 */
import * as v from "valibot";

const address = v.object({
  name: v.optional(v.string()),
  address: v.string(),
});

export const emailSummarySchema = v.object({
  uid: v.number(),
  messageId: v.string(),
  subject: v.string(),
  from: address,
  to: v.array(address),
  date: v.string(),
  flags: v.array(v.string()),
  hasAttachments: v.boolean(),
});

/** `get_email` drops whichever body fields the requested `format` excludes. */
export const emailFullSchema = v.object({
  ...emailSummarySchema.entries,
  cc: v.optional(v.array(address)),
  /** Present only when the message carries a Reply-To header. */
  replyTo: v.optional(v.array(address)),
  /** Present only when the message carries a Bcc header — i.e. one we sent. */
  bcc: v.optional(v.array(address)),
  inReplyTo: v.nullable(v.string()),
  references: v.array(v.string()),
  textBody: v.optional(v.string()),
  htmlBody: v.optional(v.string()),
  markdownBody: v.optional(v.string()),
  attachments: v.array(
    v.object({
      filename: v.string(),
      contentType: v.string(),
      size: v.number(),
      partId: v.string(),
    }),
  ),
  calendarParts: v.optional(
    v.array(
      v.object({
        partId: v.string(),
        contentType: v.string(),
        method: v.nullable(v.string()),
        filename: v.nullable(v.string()),
        size: v.number(),
        content: v.optional(v.string()),
        truncated: v.optional(v.boolean()),
      }),
    ),
  ),
});

/** One message of a conversation, tagged with the folder it was found in. */
export const threadResultSchema = v.object({
  /** The Message-ID the conversation hangs off; null when the anchor has none. */
  rootMessageId: v.nullable(v.string()),
  count: v.number(),
  /** Oldest first — reading order for a conversation. */
  messages: v.array(v.object({ ...emailSummarySchema.entries, folder: v.string() })),
});

export const searchResultSchema = v.object({
  emails: v.array(emailSummarySchema),
  count: v.number(),
});

export const folderListSchema = v.object({
  folders: v.array(
    v.object({
      path: v.string(),
      specialUse: v.optional(v.string()),
      delimiter: v.string(),
    }),
  ),
});

export const folderStatusSchema = v.object({
  total: v.number(),
  unseen: v.number(),
});

export const sendResultSchema = v.variant("status", [
  v.object({
    status: v.literal("sent"),
    messageId: v.string(),
    folder: v.string(),
    archiveStatus: v.optional(
      v.pipe(
        v.picklist(["saved", "unconfirmed"]),
        v.description(
          "Client-side Sent copy status. If unconfirmed, SMTP accepted the message; do not resend.",
        ),
      ),
    ),
  }),
  v.object({
    status: v.literal("draft"),
    uid: v.number(),
    folder: v.string(),
  }),
]);

/** update_draft: the new version, and whether the old one is gone. */
export const updateDraftResultSchema = v.object({
  status: v.literal("updated"),
  /** The new version's UID; null when the server gave no way to learn it. */
  uid: v.nullable(v.number()),
  folder: v.string(),
  /** The new version's Message-ID, a fresh one, to find it by if uid is null. */
  messageId: v.string(),
  /** The UID that was updated. It no longer names the draft. */
  previousUid: v.number(),
  /** False when the old version could not be removed and is still there. */
  previousRemoved: v.boolean(),
});

/**
 * What a bulk action by query would do, without doing it. `wouldConfirm` says
 * whether the real call will stop to ask the user first.
 */
export const dryRunResultSchema = v.object({
  status: v.literal("dry_run"),
  folder: v.string(),
  matched: v.number(),
  /** The newest matches, at most ten. */
  sample: v.array(emailSummarySchema),
  wouldConfirm: v.boolean(),
});

export const moveResultSchema = v.variant("status", [
  v.object({
    status: v.literal("moved"),
    uids: v.array(v.number()),
    /** How many messages moved. 0 when a query matched nothing. */
    count: v.number(),
    destination: v.string(),
  }),
  dryRunResultSchema,
]);

export const archiveResultSchema = v.variant("status", [
  v.object({
    status: v.literal("archived"),
    uids: v.array(v.number()),
    count: v.number(),
    /** The folder carrying the `\Archive` special-use flag. */
    destination: v.string(),
  }),
  dryRunResultSchema,
]);

export const copyResultSchema = v.object({
  status: v.literal("copied"),
  /** The source UIDs, which still exist in the source folder. */
  uids: v.array(v.number()),
  destination: v.string(),
  /**
   * Source UID paired with the UID the copy took in the destination. Present
   * only when the server supports UIDPLUS, which is what reports `COPYUID`.
   */
  copied: v.optional(v.array(v.object({ uid: v.number(), destinationUid: v.number() }))),
});

export const markResultSchema = v.variant("status", [
  v.object({
    status: v.literal("updated"),
    uids: v.array(v.number()),
    count: v.number(),
    flags: v.array(v.string()),
    action: v.picklist(["add", "remove"]),
  }),
  dryRunResultSchema,
]);

export const deleteResultSchema = v.object({
  status: v.picklist(["permanently_deleted", "moved_to_trash"]),
  uids: v.array(v.number()),
});

export const createFolderResultSchema = v.object({
  status: v.literal("created"),
  path: v.string(),
});

/** Both paths as the server reported them, so a normalised target is visible. */
export const renameFolderResultSchema = v.object({
  status: v.literal("renamed"),
  path: v.string(),
  newPath: v.string(),
});

export const deleteFolderResultSchema = v.object({
  status: v.literal("deleted"),
  path: v.string(),
  /**
   * Messages the folder held when it was deleted. Absent when the server would
   * not report a count — a `\Noselect` hierarchy node has none.
   */
  messages: v.optional(v.number()),
});

/**
 * Metadata only — the bytes ride in the result's embedded binary resource
 * block, so a large attachment is not duplicated in the payload.
 */
export const attachmentSchema = v.object({
  filename: v.string(),
  contentType: v.string(),
  size: v.number(),
  /** The `imap://` URI the bytes are addressable at, embedded or not. */
  uri: v.string(),
  /** False when the bytes exceeded the inline ceiling and only the link was returned. */
  embedded: v.boolean(),
});

/**
 * Metadata only — the RFC 822 source itself rides in the result's embedded
 * resource block, so a multi-megabyte .eml is not duplicated in the payload.
 */
export const rawEmailSchema = v.object({
  uid: v.number(),
  folder: v.string(),
  size: v.number(),
  /** The `imap://` URI the source is addressable at, embedded or not. */
  uri: v.string(),
  /** False when the source exceeded the inline ceiling and only the link was returned. */
  embedded: v.boolean(),
});
