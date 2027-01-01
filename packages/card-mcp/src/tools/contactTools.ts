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
import type { ContactUpdates, LocatedContact } from "../providers/types.js";
import { FULL_NAME_REQUIRED, duplicateContactError } from "../services/CardDavService.js";
import {
  ADDRESS_BOOK_PROP,
  booksToSearch,
  locateBookFor,
  readAcrossBooks,
  resolveAddressBook,
} from "./books.js";
import {
  contactListSchema,
  contactSchema,
  resolveResultSchema,
  transferResultSchema,
  writeResultSchema,
} from "./contactSchemas.js";

/**
 * The write tools locate rather than search: an omitted book means "find the
 * one book holding this UID", and a UID in two books is a conflict, never an
 * update-everywhere.
 */
const WRITE_BOOK_PROP = {
  type: "string",
  description:
    "Address book URL or display name (e.g. 'Work') holding the contact. If omitted, every address book is checked to locate the UID; fails if more than one holds it.",
} as const;

/** `create_contact` has to land somewhere, so its omitted-book default differs. */
const CREATE_BOOK_PROP = {
  type: "string",
  description:
    "Address book URL or display name (e.g. 'Work') to create the contact in. If omitted, uses the first available address book.",
} as const;

const DETAIL_LEVEL_PROP = {
  type: "string",
  enum: ["summary", "full"],
  description:
    "Level of detail. 'summary' (default) omits photo binary and raw otherProperties. 'full' returns the complete parsed vCard shape.",
} as const;

const TYPED_VALUE_ITEMS = (typeDesc: string, valueDesc: string) =>
  ({
    type: "object",
    properties: {
      type: { type: "string", description: typeDesc },
      value: { type: "string", description: valueDesc },
      pref: {
        type: "boolean",
        description:
          "The preferred one of its kind (vCard TYPE=pref): the default that Apple clients and Nextcloud pick. Kept when an update leaves this list untouched.",
      },
    },
    required: ["value"],
  }) as const;

const ADDRESS_ITEMS = {
  type: "object",
  properties: {
    type: { type: "string", description: "Address type (e.g., 'home', 'work')" },
    street: { type: "string", description: "Street address" },
    city: { type: "string", description: "City" },
    state: { type: "string", description: "State/province" },
    postalCode: { type: "string", description: "Postal/ZIP code" },
    country: { type: "string", description: "Country" },
    pref: {
      type: "boolean",
      description:
        "The preferred one of its kind (vCard TYPE=pref): the default that Apple clients and Nextcloud pick. Kept when an update leaves this list untouched.",
    },
  },
} as const;

const SOCIAL_PROFILE_ITEMS = {
  type: "object",
  properties: {
    type: { type: "string", description: "Network (e.g., 'twitter', 'linkedin', 'mastodon')" },
    handle: { type: "string", description: "Username on that network" },
    url: { type: "string", description: "Profile URL" },
  },
  required: ["type"],
} as const;

/**
 * Marks a JSON Schema property nullable, so `update_contact` can clear it.
 * Absent keeps the stored value; `null` clears it; a value replaces it.
 */
function nullable<T extends { type: string; description: string }>(
  prop: T,
): Omit<T, "type"> & { type: [T["type"], "null"] } {
  const { type, description, ...rest } = prop;
  return {
    ...rest,
    type: [type, "null"],
    description: `${description}. Pass null to clear.`,
  } as any;
}

const TRANSFER_UIDS_PROP = {
  type: "array",
  items: { type: "string", description: "UID of a contact to transfer" },
  // minItems lets a client reject the empty case before a round trip; the
  // service still refuses it, since the schema is advice and not a guarantee.
  minItems: 1,
  description:
    "UIDs of the contacts to transfer. Repeats are ignored. The source book is read once for the whole batch.",
} as const;

/**
 * Unlike the single-contact tools' optional `addressBook`, a transfer names
 * both ends. Moving out of whichever book happened to sort first is not a
 * thing a caller can mean, and getting it wrong relocates the wrong contacts.
 */
const SOURCE_BOOK_PROP = {
  type: "string",
  description: "Source address book URL or display name (e.g. 'Personal').",
} as const;

const TARGET_BOOK_PROP = {
  type: "string",
  description:
    "Target address book URL or display name (e.g. 'Work'). Must differ from the source.",
} as const;

/** What `list_contacts` returns unless asked for more: a screenful, not an address book. */
const DEFAULT_LIMIT = 100;

const byName = new Intl.Collator("en", { sensitivity: "base" });

/**
 * By name, then by what makes a contact unique. Paging needs an order that is
 * the same on every call, and a server promises none.
 */
function inListOrder(
  a: Contact & { addressBook: string },
  b: Contact & { addressBook: string },
): number {
  const [idA, idB] = [a, b].map((c) => `${c.uid}\n${c.addressBook}`);
  return byName.compare(a.fullName, b.fullName) || (idA < idB ? -1 : idA > idB ? 1 : 0);
}

type ListArgs = {
  query?: string;
  addressBook?: string;
  detailLevel?: "summary" | "full";
  includeGroups?: boolean;
  limit?: number;
  offset?: number;
};
type GetArgs = { uid: string; addressBook?: string; detailLevel?: "summary" | "full" };
/**
 * The `Contact` fields `update_contact` can write, and the single source of
 * truth for both the arg type and the copy loop in its handler. Deriving the
 * types from `Contact` through `Pick` is what makes drift a compile error: a
 * name that is not a `Contact` key, or a field whose type changes there, stops
 * the build instead of being silently swallowed by a cast.
 */
export const UPDATABLE_FIELDS = [
  "fullName",
  "firstName",
  "lastName",
  "middleName",
  "namePrefix",
  "nameSuffix",
  "emails",
  "phones",
  "addresses",
  "urls",
  "organization",
  "orgUnits",
  "title",
  "role",
  "nickname",
  "birthday",
  "categories",
  "note",
  "socialProfiles",
] as const;

type UpdatableField = (typeof UPDATABLE_FIELDS)[number];

/** `addressBook` is not a contact field — it selects which book to act on. */
type CreateArgs = Partial<Pick<Contact, UpdatableField>> & {
  fullName: string;
  addressBook?: string;
};
type UpdateArgs = Pick<ContactUpdates, UpdatableField> & { uid: string; addressBook?: string };
type DeleteArgs = { uid: string; addressBook?: string };
type ResolveArgs = { name: string; addressBook?: string; emailType?: string };
type TransferArgs = { uids: string[]; addressBook: string; targetAddressBook: string };

/**
 * Copies one field across when the caller supplied it. The generic `K` is what
 * types this: inside the function both sides are the same `T[K]`, where a loop
 * over a union of keys would widen them to unrelated value types and force a
 * cast.
 */
function copyDefined<T, K extends keyof T>(target: Partial<T>, source: Partial<T>, key: K): void {
  const value = source[key];
  if (value !== undefined) target[key] = value;
}

export const CONTACT_TOOLS: ReadonlyArray<ToolDef<ContactsBackend>> = [
  {
    name: "list_contacts",
    title: "List Contacts",
    description:
      "List contacts, or search them by name/email/phone/org with a query. Returns at most 100, sorted by name; `total` says how many there are, and limit and offset get the rest.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Optional search query to filter contacts by name, email, phone, or organization",
        },
        addressBook: ADDRESS_BOOK_PROP,
        detailLevel: DETAIL_LEVEL_PROP,
        includeGroups: {
          type: "boolean",
          description:
            "Include contact groups (kind='group') in the results. Default false: groups are listed by list_groups.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: `Most contacts to return. Default ${DEFAULT_LIMIT}.`,
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Contacts to skip, for the next page. Default 0.",
        },
      },
    },
    outputSchema: contactListSchema,
    handler: async (args: ListArgs, service) => {
      try {
        const books = await booksToSearch(args.addressBook, service);
        const detailLevel = args.detailLevel ?? "summary";
        const query = args.query;
        const all = await readAcrossBooks(books, (url) =>
          query
            ? service.searchContacts(url, query, { detailLevel })
            : service.fetchContacts(url, { detailLevel }),
        );
        const matching = args.includeGroups ? all : all.filter((c) => !isGroup(c));
        const offset = args.offset ?? 0;
        const contacts = matching
          .sort(inListOrder)
          .slice(offset, offset + (args.limit ?? DEFAULT_LIMIT));
        return structured({ contacts, count: contacts.length, total: matching.length });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "get_contact",
    title: "Get Contact",
    description: "Get full details of a single contact by UID.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The unique identifier (UID) of the contact" },
        addressBook: ADDRESS_BOOK_PROP,
        detailLevel: DETAIL_LEVEL_PROP,
      },
      required: ["uid"],
    },
    outputSchema: contactSchema,
    handler: async (args: GetArgs, service) => {
      try {
        const books = await booksToSearch(args.addressBook, service);
        const detailLevel = args.detailLevel ?? "summary";
        const matches = await readAcrossBooks(books, (url) =>
          service.findContacts(url, args.uid, { detailLevel }),
        );
        if (matches.length === 0) {
          throw new ContactError(
            `Contact ${args.uid} not found`,
            ErrorCode.CONTACT_NOT_FOUND,
            args.uid,
          );
        }
        // Reads treat a UID duplicated across books the way writes do: a
        // conflict to surface, not a coin toss on whichever book sorted first.
        if (matches.length > 1) {
          throw duplicateContactError(
            args.uid,
            matches.map((c) => c.addressBook),
          );
        }
        return structured(matches[0]);
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "create_contact",
    title: "Create Contact",
    description: "Create a new contact with the specified details.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        fullName: { type: "string", description: "Full display name (e.g., 'John Doe')" },
        firstName: { type: "string", description: "First/given name" },
        lastName: { type: "string", description: "Last/family name" },
        middleName: { type: "string", description: "Middle name(s)" },
        namePrefix: { type: "string", description: "Honorific prefix (e.g., 'Dr.')" },
        nameSuffix: { type: "string", description: "Honorific suffix (e.g., 'Jr.')" },
        emails: {
          type: "array",
          items: TYPED_VALUE_ITEMS("Email type (e.g., 'home', 'work')", "Email address"),
          description: "Email addresses with optional type",
        },
        phones: {
          type: "array",
          items: TYPED_VALUE_ITEMS("Phone type (e.g., 'cell', 'home', 'work')", "Phone number"),
          description: "Phone numbers with optional type",
        },
        addresses: {
          type: "array",
          items: ADDRESS_ITEMS,
          description: "Postal addresses",
        },
        urls: {
          type: "array",
          items: TYPED_VALUE_ITEMS("URL type (e.g., 'home', 'work')", "URL"),
          description: "URLs with optional type",
        },
        organization: { type: "string", description: "Company/organization name" },
        orgUnits: {
          type: "array",
          items: { type: "string" },
          description: "Organizational units within the organization (e.g., ['Engineering'])",
        },
        title: { type: "string", description: "Job title" },
        role: { type: "string", description: "Role/function within organization" },
        nickname: { type: "string", description: "Nickname" },
        birthday: { type: "string", description: "Birthday (YYYY-MM-DD)" },
        categories: {
          type: "array",
          items: { type: "string" },
          description: "Contact categories/tags",
        },
        note: { type: "string", description: "Free-text note" },
        socialProfiles: {
          type: "array",
          items: SOCIAL_PROFILE_ITEMS,
          description: "Social media profiles",
        },
        addressBook: CREATE_BOOK_PROP,
      },
      required: ["fullName"],
    },
    outputSchema: writeResultSchema,
    handler: async (args: CreateArgs, service) => {
      try {
        const addressBookUrl = await resolveAddressBook(args.addressBook, service);
        const contact: Contact = {
          uid: randomUUID(),
          fullName: args.fullName,
          firstName: args.firstName,
          lastName: args.lastName,
          middleName: args.middleName,
          namePrefix: args.namePrefix,
          nameSuffix: args.nameSuffix,
          emails: args.emails ?? [],
          phones: args.phones ?? [],
          addresses: args.addresses ?? [],
          urls: args.urls ?? [],
          organization: args.organization,
          orgUnits: args.orgUnits,
          title: args.title,
          role: args.role,
          nickname: args.nickname,
          birthday: args.birthday,
          categories: args.categories,
          note: args.note,
          socialProfiles: args.socialProfiles,
          otherProperties: [],
        };
        await service.createContact(addressBookUrl, contact);
        return structured({
          status: "created" as const,
          uid: contact.uid,
          fullName: contact.fullName,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "update_contact",
    title: "Update Contact",
    description:
      "Update an existing contact. Only provided fields are changed (merge update). Omitted fields keep their current values; pass null to clear a field.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The UID of the contact to update" },
        fullName: { type: "string", description: "New full display name" },
        firstName: nullable({ type: "string", description: "New first name" }),
        lastName: nullable({ type: "string", description: "New last name" }),
        middleName: nullable({ type: "string", description: "New middle name(s)" }),
        namePrefix: nullable({ type: "string", description: "New honorific prefix" }),
        nameSuffix: nullable({ type: "string", description: "New honorific suffix" }),
        emails: nullable({
          type: "array",
          items: TYPED_VALUE_ITEMS("Email type (e.g., 'home', 'work')", "Email address"),
          description: "New email addresses with optional type (replaces existing)",
        }),
        phones: nullable({
          type: "array",
          items: TYPED_VALUE_ITEMS("Phone type (e.g., 'cell', 'home', 'work')", "Phone number"),
          description: "New phone numbers with optional type (replaces existing)",
        }),
        addresses: nullable({
          type: "array",
          items: ADDRESS_ITEMS,
          description: "New postal addresses (replaces existing)",
        }),
        urls: nullable({
          type: "array",
          items: TYPED_VALUE_ITEMS("URL type (e.g., 'home', 'work')", "URL"),
          description: "New URLs with optional type (replaces existing)",
        }),
        organization: nullable({ type: "string", description: "New organization" }),
        orgUnits: nullable({
          type: "array",
          items: { type: "string" },
          description: "New organizational units (replaces existing)",
        }),
        title: nullable({ type: "string", description: "New job title" }),
        role: nullable({ type: "string", description: "New role/function within organization" }),
        nickname: nullable({ type: "string", description: "New nickname" }),
        birthday: nullable({ type: "string", description: "New birthday (YYYY-MM-DD)" }),
        categories: nullable({
          type: "array",
          items: { type: "string" },
          description: "New contact categories/tags (replaces existing)",
        }),
        note: nullable({ type: "string", description: "New note" }),
        socialProfiles: nullable({
          type: "array",
          items: SOCIAL_PROFILE_ITEMS,
          description: "New social media profiles (replaces existing)",
        }),
        addressBook: WRITE_BOOK_PROP,
      },
      required: ["uid"],
    },
    outputSchema: writeResultSchema,
    handler: async (args: UpdateArgs, service) => {
      try {
        // Cheap validation first: on a multi-book account the locate below
        // scans every book, and an invalid request should not pay for that.
        if (args.fullName === null) {
          throw new ValidationError(FULL_NAME_REQUIRED, "fullName");
        }
        const { bookUrl, located } = await locateBookFor(args.uid, args.addressBook, service);
        // The service refuses a group here (use update_group), on the card it
        // actually reads, whichever locate path was taken.
        const updates: ContactUpdates = {};
        for (const field of UPDATABLE_FIELDS) {
          copyDefined(updates, args, field);
        }

        await service.updateContact(bookUrl, args.uid, updates, { located });
        return structured({ status: "updated" as const, uid: args.uid });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "delete_contact",
    title: "Delete Contact",
    description:
      "Delete a contact by UID. This action cannot be undone, and asks the user to confirm before deleting.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "The UID of the contact to delete" },
        addressBook: WRITE_BOOK_PROP,
      },
      required: ["uid"],
    },
    outputSchema: writeResultSchema,
    handler: async (args: DeleteArgs, service, ctx) => {
      // Found before the gate, so the prompt names the person being deleted
      // rather than echoing a UID back, and an unknown UID fails without
      // asking to delete nothing. The confirmed retry repeats the lookup.
      let bookUrl: string;
      let located: LocatedContact;
      let label: string;
      try {
        const found = await locateBookFor(args.uid, args.addressBook, service);
        bookUrl = found.bookUrl;
        label = found.label;
        if (args.addressBook) {
          // locateBookFor labels an explicit book with the caller's own text,
          // which may be a URL; the prompt names the book as it is called.
          const entry = await service.findAddressBookEntry(args.addressBook);
          label = entry.displayName || entry.url;
        }
        located =
          found.located ?? (await service.locateContact(args.uid, [{ url: found.bookUrl, label }]));
      } catch (err) {
        return toolError(err);
      }

      const card = parseVCard(located.data);
      const name = card.fullName.trim();
      const kind = isGroup(card) ? "group" : "contact";
      const gate = confirmDestructive(
        ctx,
        "confirm_delete_contact",
        `Permanently delete ${kind} ${name ? `"${promptText(name)}"` : args.uid} from address book "${label}"? This cannot be undone.`,
        { title: "Delete it?" },
      );
      if (gate.status === "interrupt") return gate.result;

      try {
        await service.deleteContact(bookUrl, args.uid, { located });
        return structured({ status: "deleted" as const, uid: args.uid });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "resolve_contact",
    title: "Resolve Contact to Email",
    description:
      "Given a person's name, resolve to email. Each contact resolves to its preferred email (the default Apple clients and Nextcloud pick), else its first; pass emailType (e.g. 'work') to get that kind of address instead. Returns { status: 'resolved', fullName, email, emailType? } on a single match; { status: 'ambiguous', candidates: [...] } when multiple contacts match (caller must disambiguate); { status: 'not_found', message } when no contact with email matches — or, with emailType, none has an email of that type (another type is never substituted).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name to search for (partial matches allowed)" },
        emailType: {
          type: "string",
          description:
            "Only consider emails of this type, case-insensitive (e.g. 'work', 'home'). It matches an email's `type` as get_contact reports it, where an Apple custom label (e.g. 'Company') replaces the TYPE, so check get_contact when a type you expect is not found. Among the matches the preferred one wins, else the first. Omit for the contact's preferred email of any type.",
        },
        addressBook: ADDRESS_BOOK_PROP,
      },
      required: ["name"],
    },
    outputSchema: resolveResultSchema,
    handler: async (args: ResolveArgs, service) => {
      try {
        const books = await booksToSearch(args.addressBook, service);
        return structured(
          await service.resolveContact(
            books.map((b) => ({ url: b.url, label: b.label })),
            args.name,
            { emailType: args.emailType },
          ),
        );
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "move_contacts",
    title: "Move Contacts",
    description:
      "Move contacts to another address book. Each contact keeps its UID — it is the same person, filed somewhere else. Both address books must be named; neither defaults. Reports per contact, so one unknown UID does not strand the rest of the batch. Groups are refused (their members must stay in the same book). Retrying a move that already succeeded reports its UIDs as not found in the source, because they are no longer there — that is a completed move, not a failed one.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uids: TRANSFER_UIDS_PROP,
        addressBook: SOURCE_BOOK_PROP,
        targetAddressBook: TARGET_BOOK_PROP,
      },
      required: ["uids", "addressBook", "targetAddressBook"],
    },
    outputSchema: transferResultSchema,
    handler: async (args: TransferArgs, service) => {
      try {
        const [from, to] = await Promise.all([
          service.findAddressBook(args.addressBook),
          service.findAddressBook(args.targetAddressBook),
        ]);
        const outcome = await service.moveContacts(from, to, args.uids);
        return structured({
          status: "moved" as const,
          from,
          to,
          transferred: outcome.transferred,
          ...(outcome.failed.length > 0 ? { failed: outcome.failed } : {}),
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
  {
    name: "copy_contacts",
    title: "Copy Contacts",
    description:
      "Copy contacts into another address book, leaving the originals in place. Each copy is a new contact and gets a new UID, returned as newUid — two vCards sharing a UID in one account is a sync hazard. Both address books must be named; neither defaults. Groups are refused (their members must stay in the same book).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uids: TRANSFER_UIDS_PROP,
        addressBook: SOURCE_BOOK_PROP,
        targetAddressBook: TARGET_BOOK_PROP,
      },
      required: ["uids", "addressBook", "targetAddressBook"],
    },
    outputSchema: transferResultSchema,
    handler: async (args: TransferArgs, service) => {
      try {
        const [from, to] = await Promise.all([
          service.findAddressBook(args.addressBook),
          service.findAddressBook(args.targetAddressBook),
        ]);
        const outcome = await service.copyContacts(from, to, args.uids);
        return structured({
          status: "copied" as const,
          from,
          to,
          transferred: outcome.transferred,
          ...(outcome.failed.length > 0 ? { failed: outcome.failed } : {}),
        });
      } catch (err) {
        return toolError(err);
      }
    },
  },
];
