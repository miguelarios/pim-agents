/**
 * Contact groups: vCards with `KIND:group` (or Apple's vCard 3.0
 * `X-ADDRESSBOOKSERVER-KIND:group`) whose `MEMBER` lines name other
 * contacts by UID. A group lives in one address book and, on every server
 * that implements them, can only refer to contacts in that same book — so
 * membership is validated against the group's book, never the account.
 */
import { randomUUID } from "node:crypto";
import {
  type Contact,
  ContactError,
  ErrorCode,
  ValidationError,
  isGroup,
  parseVCard,
} from "@miguelarios/pim-core";
import {
  type ToolDef,
  confirmDestructive,
  promptText,
  structured,
  toolError,
} from "@miguelarios/pim-core/mcp";
import type { ContactsBackend } from "../providers/ContactsBackend.js";
import type { LocatedContact } from "../providers/types.js";
import { duplicateContactError } from "../services/CardDavService.js";
import { pickPreferred } from "../services/preferred.js";
import {
  ADDRESS_BOOK_PROP,
  type BookRef,
  booksToSearch,
  locateBookFor,
  readAcrossBooks,
  resolveAddressBook,
} from "./books.js";
import { groupDetailSchema, groupListSchema, groupWriteResultSchema } from "./groupSchemas.js";

const MEMBER_UIDS_PROP = (description: string) =>
  ({
    type: "array",
    items: { type: "string", description: "UID of a contact in the group's address book" },
    description,
  }) as const;

type ListArgs = { addressBook?: string };
type GetArgs = { uid: string; addressBook?: string };
type CreateArgs = { name: string; members?: string[]; addressBook?: string };
type UpdateArgs = {
  uid: string;
  name?: string;
  addMembers?: string[];
  removeMembers?: string[];
  addressBook?: string;
};
type DeleteArgs = { uid: string; addressBook?: string };

interface LoadedGroup {
  bookUrl: string;
  label: string;
  group: Contact;
  /** The group's own card, so a write can reuse this read instead of fetching the book again. */
  located: LocatedContact;
}

/** An individual's UID is refused rather than treated as an empty group. */
function assertIsGroup(uid: string, group: Contact): void {
  if (!isGroup(group)) {
    throw new ValidationError(`Contact ${uid} (${group.fullName}) is not a group`, "uid");
  }
}

/**
 * Loads a group together with the whole book it lives in, for callers that
 * need the members: one fetch serves both the lookup and the member list.
 */
async function loadGroupWithBook(
  uid: string,
  explicit: string | undefined,
  service: ContactsBackend,
): Promise<LoadedGroup & { book: Contact[] }> {
  const { bookUrl, label } = await locateBookFor(uid, explicit, service);
  const entries = await service.fetchBook(bookUrl, { detailLevel: "summary" });
  const entry = entries.find((e) => e.contact.uid === uid);
  if (!entry) {
    throw new ContactError(`Group ${uid} not found`, ErrorCode.CONTACT_NOT_FOUND, uid);
  }
  assertIsGroup(uid, entry.contact);
  return {
    bookUrl,
    label,
    group: entry.contact,
    located: entry.located,
    book: entries.map((e) => e.contact),
  };
}

/**
 * Finds a group for reading. Unlike {@link loadGroupWithBook}, which a write
 * uses for the stored card, this first looks in the books the backend already
 * holds. Only the others are asked for the UID, and only the group's own book
 * is read whole: another one can be large enough to matter.
 */
async function readGroupWithBook(
  uid: string,
  explicit: string | undefined,
  service: ContactsBackend,
): Promise<{ label: string; group: Contact; book: Contact[] }> {
  const books = await booksToSearch(explicit, service);
  const hits = (
    await Promise.all(
      books.map(async (ref) => {
        const held = ref.listed && service.heldContacts(ref.listed);
        const found = held
          ? held.some((c) => c.uid === uid)
          : books.length === 1 || (await isInBook(uid, ref, service));
        return found ? [{ ...ref, held }] : [];
      }),
    )
  ).flat();
  if (hits.length > 1) {
    throw duplicateContactError(
      uid,
      hits.map((h) => h.label),
    );
  }
  if (hits.length === 0) {
    throw new ContactError(
      books.length > 1 ? `Contact ${uid} not found in any address book` : `Group ${uid} not found`,
      ErrorCode.CONTACT_NOT_FOUND,
      uid,
    );
  }
  const [{ url, label, listed, held }] = hits;
  const book = held ?? (await service.fetchContacts(url, { detailLevel: "summary", listed }));
  const group = book.find((c) => c.uid === uid);
  if (!group) throw new ContactError(`Group ${uid} not found`, ErrorCode.CONTACT_NOT_FOUND, uid);
  assertIsGroup(uid, group);
  return { label, group, book };
}

async function isInBook(uid: string, book: BookRef, service: ContactsBackend): Promise<boolean> {
  try {
    await service.locateContact(uid, [book]);
    return true;
  } catch (err) {
    if (err instanceof ContactError && err.code === ErrorCode.CONTACT_NOT_FOUND) return false;
    throw err;
  }
}

/**
 * Loads just the group card. When `locateBookFor` already found it (several
 * books, none named) no book is fetched at all; otherwise the book is read
 * once, the same as {@link loadGroupWithBook}.
 */
async function loadGroup(
  uid: string,
  explicit: string | undefined,
  service: ContactsBackend,
): Promise<LoadedGroup> {
  const { bookUrl, label, located } = await locateBookFor(uid, explicit, service);
  if (!located) return loadGroupWithBook(uid, explicit, service);
  const group = parseVCard(located.data);
  assertIsGroup(uid, group);
  return { bookUrl, label, group, located };
}

/**
 * Every UID must name an individual in the book: a UID from another book
 * would be a dangling reference on the server, and a nested group is not
 * something the clients that render groups understand.
 */
function assertMembersInBook(uids: string[], book: Contact[]): void {
  const byUid = new Map(book.map((c) => [c.uid, c]));
  const missing = uids.filter((uid) => !byUid.has(uid));
  if (missing.length > 0) {
    throw new ValidationError(
      `Members must be contacts in the group's address book; not found there: ${missing.join(", ")}`,
    );
  }
  const groups = uids.filter((uid) => isGroup(byUid.get(uid) as Contact));
  if (groups.length > 0) {
    throw new ValidationError(`A group cannot contain another group: ${groups.join(", ")}`);
  }
}

const dedupe = (uids: string[]): string[] => [...new Set(uids)];

export const GROUP_TOOLS: ReadonlyArray<ToolDef<ContactsBackend>> = [
  {
    name: "list_groups",
    title: "List Contact Groups",
    description:
      "List contact groups (distribution lists) with their member counts. Pass the UID to get_group for the members.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: { addressBook: ADDRESS_BOOK_PROP },
    },
    outputSchema: groupListSchema,
    handler: async (args: ListArgs, service) => {
      try {
        const books = await booksToSearch(args.addressBook, service);
        const contacts = await readAcrossBooks(books, (url, listed) =>
          service.fetchContacts(url, { detailLevel: "summary", listed }),
        );
        const groups = contacts.filter(isGroup).map((g) => ({
          uid: g.uid,
          name: g.fullName,
          memberCount: g.members?.length ?? 0,
          addressBook: g.addressBook,
        }));
        return structured({ groups, count: groups.length });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "get_group",
    title: "Get Contact Group",
    description:
      "Get a contact group with its members resolved to contacts (UID, name, preferred email, else first). Member UIDs the address book no longer holds are listed under missingMembers.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The UID of the group" },
        addressBook: ADDRESS_BOOK_PROP,
      },
      required: ["uid"],
    },
    outputSchema: groupDetailSchema,
    handler: async (args: GetArgs, service) => {
      try {
        const { label, group, book } = await readGroupWithBook(args.uid, args.addressBook, service);
        const byUid = new Map(book.map((c) => [c.uid, c]));
        const members: Array<{ uid: string; fullName: string; email?: string }> = [];
        const missingMembers: string[] = [];
        for (const uid of group.members ?? []) {
          const member = byUid.get(uid);
          if (!member) {
            missingMembers.push(uid);
            continue;
          }
          const email = pickPreferred(member.emails)?.value;
          members.push({ uid, fullName: member.fullName, ...(email ? { email } : {}) });
        }
        return structured({
          uid: group.uid,
          name: group.fullName,
          addressBook: label,
          members,
          missingMembers,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "create_group",
    title: "Create Contact Group",
    description:
      "Create a contact group. Members are UIDs of contacts already in the same address book.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Group name (e.g., 'Book Club')" },
        members: MEMBER_UIDS_PROP("Initial member UIDs. Default: none."),
        addressBook: {
          type: "string",
          description:
            "Address book URL or display name to create the group in. If omitted, uses the first available address book.",
        },
      },
      required: ["name"],
    },
    outputSchema: groupWriteResultSchema,
    handler: async (args: CreateArgs, service) => {
      try {
        const bookUrl = await resolveAddressBook(args.addressBook, service);
        const members = dedupe(args.members ?? []);
        if (members.length > 0) {
          const book = await service.fetchContacts(bookUrl, { detailLevel: "summary" });
          assertMembersInBook(members, book);
        }
        const group: Contact = {
          uid: randomUUID(),
          fullName: args.name,
          kind: "group",
          members,
          emails: [],
          phones: [],
          addresses: [],
          urls: [],
          otherProperties: [],
        };
        await service.createContact(bookUrl, group);
        return structured({
          status: "created" as const,
          uid: group.uid,
          name: group.fullName,
          memberCount: members.length,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "update_group",
    title: "Update Contact Group",
    description:
      "Rename a contact group and/or add and remove members. Members are UIDs of contacts in the group's address book. Repeats and already-present additions are ignored.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The UID of the group" },
        name: { type: "string", description: "New group name" },
        addMembers: MEMBER_UIDS_PROP("UIDs to add"),
        removeMembers: MEMBER_UIDS_PROP("UIDs to remove"),
        addressBook: ADDRESS_BOOK_PROP,
      },
      required: ["uid"],
    },
    outputSchema: groupWriteResultSchema,
    handler: async (args: UpdateArgs, service) => {
      try {
        const add = dedupe(args.addMembers ?? []);
        const remove = new Set(args.removeMembers ?? []);
        if (args.name === undefined && add.length === 0 && remove.size === 0) {
          throw new ValidationError("Nothing to update: pass name, addMembers, or removeMembers");
        }
        const both = add.filter((uid) => remove.has(uid));
        if (both.length > 0) {
          throw new ValidationError(
            `Cannot both add and remove the same member: ${both.join(", ")}`,
            "addMembers",
          );
        }
        // Only an addition needs the rest of the book, to validate the new
        // members; a rename or removal works from the group card alone.
        let loaded: LoadedGroup;
        if (add.length > 0) {
          const withBook = await loadGroupWithBook(args.uid, args.addressBook, service);
          assertMembersInBook(add, withBook.book);
          loaded = withBook;
        } else {
          loaded = await loadGroup(args.uid, args.addressBook, service);
        }
        const { bookUrl, group, located } = loaded;
        const members = dedupe([...(group.members ?? []), ...add]).filter(
          (uid) => !remove.has(uid),
        );
        const name = args.name ?? group.fullName;
        // The merge re-reads the stored card and only overlays these fields,
        // so `kind: "group"` survives a rename: nothing here can demote a
        // group to an individual.
        await service.updateContact(
          bookUrl,
          group.uid,
          {
            ...(args.name !== undefined ? { fullName: args.name } : {}),
            members,
          },
          { located, allowGroup: true },
        );
        return structured({
          status: "updated" as const,
          uid: group.uid,
          name,
          memberCount: members.length,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "delete_group",
    title: "Delete Contact Group",
    description:
      "Delete a contact group. The member contacts are not deleted. This cannot be undone, and asks the user to confirm first.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The UID of the group" },
        addressBook: ADDRESS_BOOK_PROP,
      },
      required: ["uid"],
    },
    outputSchema: groupWriteResultSchema,
    handler: async (args: DeleteArgs, service, ctx) => {
      // The group is loaded before the gate so the prompt can name it: "delete
      // group Book Club (3 members)" is a question the user can answer, a bare
      // UID is not.
      let loaded: LoadedGroup;
      try {
        loaded = await loadGroup(args.uid, args.addressBook, service);
      } catch (err) {
        return toolError(err);
      }
      const { bookUrl, group, located } = loaded;
      const gate = confirmDestructive(
        ctx,
        "confirm_delete_group",
        `Delete the group "${promptText(group.fullName)}" (${group.members?.length ?? 0} members)? The member contacts are kept. This cannot be undone.`,
        { title: "Delete the group?" },
      );
      if (gate.status === "interrupt") return gate.result;

      try {
        await service.deleteContact(bookUrl, group.uid, { located });
        return structured({
          status: "deleted" as const,
          uid: group.uid,
          name: group.fullName,
          memberCount: group.members?.length ?? 0,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
];
