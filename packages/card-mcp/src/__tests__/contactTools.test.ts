import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { CONTACT_TOOLS, UPDATABLE_FIELDS } from "../tools/contactTools.js";

/** Minimal handler context: no multi-round-trip input responses carried. */
const emptyCtx = { mcpReq: { inputResponses: undefined } } as unknown as ServerContext;
/** A context in which the user has already accepted `confirm_delete_contact`. */
const confirmedCtx = {
  mcpReq: {
    inputResponses: {
      confirm_delete_contact: { action: "accept", content: { confirm: true } },
    },
  },
} as unknown as ServerContext;

/** Invokes one tool's handler directly, bypassing the MCP transport. */
function callTool(
  name: string,
  args: Record<string, unknown>,
  service: unknown,
  ctx: ServerContext = emptyCtx,
) {
  const tool = CONTACT_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  // test-only invocation of a heterogeneous handler
  return tool.handler(args as any, service as any, ctx) as Promise<any>;
}

describe("CONTACT_TOOLS definitions", () => {
  it("defines 8 tools", () => {
    expect(CONTACT_TOOLS).toHaveLength(8);
  });

  it("all tools have name, title, description, and inputSchema", () => {
    for (const tool of CONTACT_TOOLS) {
      expect(tool.name).toBeDefined();
      expect(tool.title, tool.name).toBeDefined();
      expect(tool.description).toBeDefined();
      expect(tool.inputSchema).toBeDefined();
      expect((tool.inputSchema as { type: string }).type).toBe("object");
    }
  });

  it("all tools declare an output schema", () => {
    for (const tool of CONTACT_TOOLS) {
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it("all tools declare a complete set of behaviour annotations", () => {
    for (const tool of CONTACT_TOOLS) {
      for (const hint of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const) {
        expect(typeof tool.annotations[hint], `${tool.name}.${hint}`).toBe("boolean");
      }
    }
  });

  it("uses tool names the spec allows", () => {
    for (const tool of CONTACT_TOOLS) {
      expect(tool.name, tool.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
    }
  });

  it("defines the expected tool names", () => {
    const names = CONTACT_TOOLS.map((t) => t.name);
    expect(names).toContain("list_contacts");
    expect(names).toContain("get_contact");
    expect(names).toContain("create_contact");
    expect(names).toContain("update_contact");
    expect(names).toContain("delete_contact");
    expect(names).toContain("resolve_contact");
  });

  it("list_contacts has query and addressBook params", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "list_contacts")!;
    expect((tool.inputSchema as any).properties).toHaveProperty("query");
    expect((tool.inputSchema as any).properties).toHaveProperty("addressBook");
  });

  it("create_contact requires fullName", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "create_contact")!;
    expect((tool.inputSchema as any).required).toContain("fullName");
  });

  it("resolve_contact requires name", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "resolve_contact")!;
    expect((tool.inputSchema as any).required).toContain("name");
  });

  it("create_contact has typed email/phone schemas and new fields", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "create_contact")!;
    const props = (tool.inputSchema as any).properties as Record<string, any>;

    // emails should be array of objects with type and value
    expect(props.emails.type).toBe("array");
    expect(props.emails.items.type).toBe("object");
    expect(props.emails.items.properties.value).toBeDefined();
    expect(props.emails.items.properties.type).toBeDefined();

    // phones should be array of objects with type and value
    expect(props.phones.type).toBe("array");
    expect(props.phones.items.type).toBe("object");
    expect(props.phones.items.properties.value).toBeDefined();
    expect(props.phones.items.properties.type).toBeDefined();

    // new fields exist
    expect(props.addresses).toBeDefined();
    expect(props.urls).toBeDefined();
    expect(props.role).toBeDefined();
    expect(props.nickname).toBeDefined();
    expect(props.birthday).toBeDefined();
    expect(props.categories).toBeDefined();
  });

  it("update_contact has typed email/phone schemas and new fields", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "update_contact")!;
    const props = (tool.inputSchema as any).properties as Record<string, any>;
    expect(props.emails.type).toEqual(["array", "null"]);
    expect(props.emails.items.type).toBe("object");
    expect(props.addresses).toBeDefined();
    expect(props.urls).toBeDefined();
    expect(props.role).toBeDefined();
    expect(props.nickname).toBeDefined();
    expect(props.birthday).toBeDefined();
    expect(props.categories).toBeDefined();
  });

  it("read-only tools carry readOnlyHint; destructive tools carry destructiveHint", () => {
    const byName = Object.fromEntries(CONTACT_TOOLS.map((t) => [t.name, t]));
    for (const name of ["list_contacts", "get_contact", "resolve_contact"]) {
      expect(byName[name].annotations.readOnlyHint, name).toBe(true);
    }
    expect(byName.delete_contact.annotations.destructiveHint).toBe(true);
    expect(byName.create_contact.annotations.readOnlyHint).toBe(false);
    expect(byName.create_contact.annotations.idempotentHint).toBe(false);
  });
});

describe("contactTools detailLevel wiring", () => {
  it("list_contacts passes detailLevel to service (default summary)", async () => {
    const fetchSpy = vi.fn().mockResolvedValue([]);
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "book1", displayName: "x" }]),
      fetchContacts: fetchSpy,
      searchContacts: vi.fn().mockResolvedValue([]),
    };
    await callTool("list_contacts", {}, fakeService);
    expect(fetchSpy).toHaveBeenCalledWith("book1", { detailLevel: "summary" });
  });

  it("list_contacts respects explicit detailLevel=full", async () => {
    const fetchSpy = vi.fn().mockResolvedValue([]);
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "book1", displayName: "x" }]),
      fetchContacts: fetchSpy,
      searchContacts: vi.fn().mockResolvedValue([]),
    };
    await callTool("list_contacts", { detailLevel: "full" }, fakeService);
    expect(fetchSpy).toHaveBeenCalledWith("book1", { detailLevel: "full" });
  });

  it("get_contact passes detailLevel to service", async () => {
    const findSpy = vi.fn().mockResolvedValue([
      {
        uid: "u1",
        fullName: "X",
        emails: [],
        phones: [],
        addresses: [],
        urls: [],
        otherProperties: [],
      },
    ]);
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "book1", displayName: "x" }]),
      findContacts: findSpy,
    };
    await callTool("get_contact", { uid: "u1", detailLevel: "full" }, fakeService);
    expect(findSpy).toHaveBeenCalledWith("book1", "u1", { detailLevel: "full" });
  });
});

describe("resolve_contact handler new shape", () => {
  it("returns resolved JSON on single match", async () => {
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
      resolveContact: vi.fn().mockResolvedValue({
        status: "resolved",
        fullName: "Patrick",
        email: "n@t.com",
      }),
    };
    const res = await callTool("resolve_contact", { name: "Patrick" }, fakeService);
    expect(res.structuredContent).toEqual({
      status: "resolved",
      fullName: "Patrick",
      email: "n@t.com",
    });
    // The spec requires the serialized JSON alongside structuredContent.
    expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
  });

  it("returns ambiguous JSON with candidates array on multi-match", async () => {
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
      resolveContact: vi.fn().mockResolvedValue({
        status: "ambiguous",
        candidates: [
          { fullName: "Alice Brown", email: "a@x.com", uid: "u1" },
          { fullName: "Alice Smith", email: "r@x.com", uid: "u2" },
        ],
      }),
    };
    const res = await callTool("resolve_contact", { name: "Alice" }, fakeService);
    expect(res.structuredContent.status).toBe("ambiguous");
    expect(res.structuredContent.candidates).toHaveLength(2);
  });

  it("returns not_found JSON with message", async () => {
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
      resolveContact: vi.fn().mockResolvedValue({
        status: "not_found",
        message: 'No contact with email found matching "Nobody"',
      }),
    };
    const res = await callTool("resolve_contact", { name: "Nobody" }, fakeService);
    expect(res.structuredContent.status).toBe("not_found");
    expect(res.structuredContent.message).toContain("Nobody");
  });

  it("passes emailType through to the service and returns it", async () => {
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
      resolveContact: vi.fn().mockResolvedValue({
        status: "resolved",
        fullName: "First Last",
        email: "first.last@company.com",
        emailType: "work",
      }),
    };
    const res = await callTool(
      "resolve_contact",
      { name: "First", emailType: "work" },
      fakeService,
    );
    expect(fakeService.resolveContact).toHaveBeenCalledWith(expect.any(Array), "First", {
      emailType: "work",
    });
    expect(res.structuredContent.emailType).toBe("work");
  });

  it("advertises an optional emailType input", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "resolve_contact")!;
    const schema = tool.inputSchema as any;
    expect(schema.properties.emailType.type).toBe("string");
    expect(schema.required).toEqual(["name"]);
  });
});

describe("address book name resolution", () => {
  it("resolves a display name through the service", async () => {
    const fetchSpy = vi.fn().mockResolvedValue([]);
    const fakeService = {
      findAddressBook: vi.fn().mockResolvedValue("/dav/work/"),
      fetchContacts: fetchSpy,
    };
    await callTool("list_contacts", { addressBook: "Work" }, fakeService);
    expect(fakeService.findAddressBook).toHaveBeenCalledWith("Work");
    expect(fetchSpy).toHaveBeenCalledWith("/dav/work/", { detailLevel: "summary" });
  });

  it("passes a URL through the same resolution path", async () => {
    const fetchSpy = vi.fn().mockResolvedValue([]);
    const fakeService = {
      findAddressBook: vi.fn().mockImplementation(async (ref: string) => ref),
      fetchContacts: fetchSpy,
    };
    await callTool("list_contacts", { addressBook: "/dav/other/" }, fakeService);
    expect(fetchSpy).toHaveBeenCalledWith("/dav/other/", { detailLevel: "summary" });
  });

  it("searches every book when omitted, tagging each contact with its book", async () => {
    const mk = (uid: string) => ({
      uid,
      fullName: uid,
      emails: [],
      phones: [],
      addresses: [],
      urls: [],
      otherProperties: [],
    });
    const fetchSpy = vi.fn(async (url: string) => (url === "book1" ? [mk("a")] : [mk("b")]));
    const fakeService = {
      listAddressBooks: vi.fn().mockResolvedValue([
        { url: "book1", displayName: "Personal" },
        { url: "book2", displayName: "" },
      ]),
      findAddressBook: vi.fn(),
      fetchContacts: fetchSpy,
    };
    const res = await callTool("list_contacts", {}, fakeService);
    expect(fakeService.findAddressBook).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledWith("book1", { detailLevel: "summary" });
    expect(fetchSpy).toHaveBeenCalledWith("book2", { detailLevel: "summary" });
    expect(res.structuredContent.count).toBe(2);
    // A nameless book is tagged with its URL, so the tag is always something
    // the caller can pass straight back as `addressBook`.
    expect(res.structuredContent.contacts.map((c: any) => c.addressBook)).toEqual([
      "Personal",
      "book2",
    ]);
  });

  it("tags contacts from an explicit book with the reference the caller gave", async () => {
    const fakeService = {
      findAddressBook: vi.fn().mockResolvedValue("/dav/work/"),
      fetchContacts: vi.fn().mockResolvedValue([
        {
          uid: "a",
          fullName: "A",
          emails: [],
          phones: [],
          addresses: [],
          urls: [],
          otherProperties: [],
        },
      ]),
    };
    const res = await callTool("list_contacts", { addressBook: "Work" }, fakeService);
    expect(res.structuredContent.contacts[0].addressBook).toBe("Work");
  });

  it("surfaces an unknown name as ADDRESSBOOK_NOT_FOUND", async () => {
    const { ContactError, ErrorCode } = await import("@miguelarios/pim-core");
    const fakeService = {
      findAddressBook: vi
        .fn()
        .mockRejectedValue(
          new ContactError('No address book named "Nope"', ErrorCode.ADDRESSBOOK_NOT_FOUND),
        ),
      fetchContacts: vi.fn(),
    };
    const res = await callTool("list_contacts", { addressBook: "Nope" }, fakeService);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error).toBe("ADDRESSBOOK_NOT_FOUND");
    expect(fakeService.fetchContacts).not.toHaveBeenCalled();
  });
});

describe("update_contact field forwarding", () => {
  const fakeService = () => ({
    listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
    findAddressBook: vi.fn().mockResolvedValue("b"),
    updateContact: vi.fn().mockResolvedValue(undefined),
  });

  it("forwards exactly the supplied fields and nothing else", async () => {
    const service = fakeService();
    const res = await callTool(
      "update_contact",
      { uid: "u1", note: "", emails: [{ type: "work", value: "a@b.c" }] },
      service,
    );

    expect(res.structuredContent).toEqual({ status: "updated", uid: "u1" });
    expect(service.updateContact).toHaveBeenCalledTimes(1);
    const [, uid, updates] = service.updateContact.mock.calls[0];
    expect(uid).toBe("u1");
    // Exact key set: an omitted field must not reach the merge as `undefined`,
    // and a supplied-but-falsy one (note: "") must survive.
    expect(Object.keys(updates).sort()).toEqual(["emails", "note"]);
    expect(updates).toEqual({ note: "", emails: [{ type: "work", value: "a@b.c" }] });
  });

  it("carries every updatable field through when all are supplied", async () => {
    const service = fakeService();
    const args = {
      uid: "u1",
      fullName: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      emails: [{ value: "ada@example.com" }],
      phones: [{ type: "cell", value: "+1 555 0100" }],
      addresses: [{ type: "home", street: "1 Analytical Way", city: "London" }],
      urls: [{ value: "https://example.com" }],
      organization: "Analytical Engines",
      title: "Countess",
      role: "Mathematician",
      nickname: "Ada",
      birthday: "1815-12-10",
      categories: ["friends"],
      note: "First programmer",
    };
    await callTool("update_contact", args, service);

    const { uid: _uid, ...expected } = args;
    expect(service.updateContact.mock.calls[0][2]).toEqual(expected);
  });

  it("never forwards addressBook — it selects the book, it is not a contact field", async () => {
    const service = fakeService();
    await callTool("update_contact", { uid: "u1", addressBook: "b", note: "n" }, service);
    expect(service.updateContact.mock.calls[0][2]).toEqual({ note: "n" });
  });

  it("every writable property in the input schema is an updatable field", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "update_contact")!;
    const properties = Object.keys(
      (tool.inputSchema as { properties: Record<string, unknown> }).properties,
    );
    // uid identifies the contact and addressBook selects the book; every other
    // advertised property has to be one the handler actually copies, or the
    // tool accepts input it silently drops.
    const advertised = properties.filter((p) => p !== "uid" && p !== "addressBook").sort();
    expect(advertised).toEqual([...UPDATABLE_FIELDS].sort());
  });
});

describe("delete_contact confirmation gate", () => {
  const CARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:Alice Smith\r\nEND:VCARD";
  const fakeService = () => ({
    listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
    findAddressBook: vi.fn().mockResolvedValue("b"),
    findAddressBookEntry: vi.fn().mockResolvedValue({ displayName: "PIM-Test", url: "b" }),
    locateContact: vi
      .fn()
      .mockResolvedValue({ bookUrl: "b", url: "b/u1.vcf", etag: '"e"', data: CARD }),
    deleteContact: vi.fn().mockResolvedValue(undefined),
  });

  it("names the contact and its book in the prompt, not just the UID", async () => {
    const service = fakeService();
    const res = await callTool("delete_contact", { uid: "u1", addressBook: "PIM-Test" }, service);
    const message = res.inputRequests.confirm_delete_contact.params.message as string;
    expect(message).toContain('"Alice Smith"');
    expect(message).not.toContain("u1"); // a UID means nothing to the person answering (#198)
    expect(message).toContain('"PIM-Test"');
    expect(message).toContain("cannot be undone");
  });

  it("names an explicitly given book by its display name, even when given as a URL", async () => {
    const service = fakeService();
    const res = await callTool(
      "delete_contact",
      { uid: "u1", addressBook: "https://dav.example.com/books/pim-test/" },
      service,
    );
    const message = res.inputRequests.confirm_delete_contact.params.message as string;
    expect(message).toContain('from address book "PIM-Test"');
    expect(message).not.toContain("https://");
  });

  it("calls a group a group, and trims the name", async () => {
    const service = fakeService();
    service.locateContact.mockResolvedValue({
      bookUrl: "b",
      url: "b/g1.vcf",
      data: "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:g1\r\nFN:  Book Club \r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD",
    });
    const res = await callTool("delete_contact", { uid: "g1", addressBook: "PIM-Test" }, service);
    expect(res.inputRequests.confirm_delete_contact.params.message).toContain(
      'Permanently delete group "Book Club" from address book',
    );
  });

  it("reports an unknown UID without asking to delete it", async () => {
    const service = fakeService();
    service.locateContact.mockRejectedValue(
      Object.assign(new Error("Contact nope not found"), { code: "CONTACT_NOT_FOUND" }),
    );
    const res = await callTool("delete_contact", { uid: "nope", addressBook: "PIM-Test" }, service);
    expect(res.inputRequests).toBeUndefined();
    expect(res.isError).toBe(true);
    expect(service.deleteContact).not.toHaveBeenCalled();
  });

  it("passes the located card on, so the delete does not look it up again", async () => {
    const service = fakeService();
    const ctx = {
      mcpReq: {
        inputResponses: {
          confirm_delete_contact: { action: "accept", content: { confirm: true } },
        },
      },
    } as unknown as ServerContext;
    await callTool("delete_contact", { uid: "u1", addressBook: "PIM-Test" }, service, ctx);
    expect(service.deleteContact).toHaveBeenCalledWith("b", "u1", {
      located: expect.objectContaining({ url: "b/u1.vcf", etag: '"e"' }),
    });
  });

  it("asks for confirmation before deleting anything", async () => {
    const service = fakeService();
    const res = await callTool("delete_contact", { uid: "u1" }, service);
    expect(res.resultType).toBe("input_required");
    expect(res.inputRequests.confirm_delete_contact).toBeDefined();
    expect(service.deleteContact).not.toHaveBeenCalled();
  });

  it("deletes once the user confirms", async () => {
    const service = fakeService();
    const ctx = {
      mcpReq: {
        inputResponses: {
          confirm_delete_contact: { action: "accept", content: { confirm: true } },
        },
      },
    } as unknown as ServerContext;
    const res = await callTool("delete_contact", { uid: "u1" }, service, ctx);
    expect(res.structuredContent).toEqual({ status: "deleted", uid: "u1" });
    expect(service.deleteContact.mock.calls[0].slice(0, 2)).toEqual(["b", "u1"]);
  });

  it("does not delete, and does not re-ask, when the user declines", async () => {
    const service = fakeService();
    const ctx = {
      mcpReq: {
        inputResponses: { confirm_delete_contact: { action: "decline" } },
      },
    } as unknown as ServerContext;
    const res = await callTool("delete_contact", { uid: "u1" }, service, ctx);
    expect(res.isError).toBe(true);
    expect(res.resultType).toBeUndefined();
    expect(service.deleteContact).not.toHaveBeenCalled();
  });

  it("does not delete when the user answers no", async () => {
    const service = fakeService();
    const ctx = {
      mcpReq: {
        inputResponses: {
          confirm_delete_contact: { action: "accept", content: { confirm: false } },
        },
      },
    } as unknown as ServerContext;
    const res = await callTool("delete_contact", { uid: "u1" }, service, ctx);
    expect(res.isError).toBe(true);
    expect(service.deleteContact).not.toHaveBeenCalled();
  });

  it("skips confirmation when PIM_MCP_CONFIRM=off", async () => {
    const service = fakeService();
    vi.stubEnv("PIM_MCP_CONFIRM", "off");
    try {
      const res = await callTool("delete_contact", { uid: "u1" }, service);
      expect(res.structuredContent).toEqual({ status: "deleted", uid: "u1" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("tool errors", () => {
  it("surfaces the PimError code to the client", async () => {
    const service = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
      findContacts: vi.fn().mockResolvedValue([]),
    };
    const res = await callTool("get_contact", { uid: "missing" }, service);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text)).toMatchObject({
      error: "CONTACT_NOT_FOUND",
      retryable: false,
    });
  });
});

describe("move_contacts / copy_contacts", () => {
  const transferService = () => ({
    findAddressBook: vi.fn(async (ref: string) =>
      ref === "Work" ? "/dav/work/" : ref === "Personal" ? "/dav/personal/" : ref,
    ),
    moveContacts: vi.fn().mockResolvedValue({ transferred: [{ uid: "u1" }], failed: [] }),
    copyContacts: vi
      .fn()
      .mockResolvedValue({ transferred: [{ uid: "u1", newUid: "new-1" }], failed: [] }),
  });

  it("defines both tools as non-destructive writes", () => {
    for (const name of ["move_contacts", "copy_contacts"]) {
      const tool = CONTACT_TOOLS.find((t) => t.name === name)!;
      expect(tool, name).toBeDefined();
      expect(tool.outputSchema, name).toBeDefined();
      // Neither destroys data: move relocates, copy adds.
      expect(tool.annotations.destructiveHint, name).toBe(false);
      expect(tool.annotations.readOnlyHint, name).toBe(false);
    }
  });

  it("requires both books and the uids — neither end defaults", () => {
    for (const name of ["move_contacts", "copy_contacts"]) {
      const tool = CONTACT_TOOLS.find((t) => t.name === name)!;
      const required = (tool.inputSchema as { required?: string[] }).required ?? [];
      expect(required.sort(), name).toEqual(["addressBook", "targetAddressBook", "uids"]);
    }
  });

  it("resolves both books by display name and reports the resolved URLs", async () => {
    const service = transferService();
    const res = await callTool(
      "move_contacts",
      { uids: ["u1"], addressBook: "Personal", targetAddressBook: "Work" },
      service,
    );

    expect(service.findAddressBook).toHaveBeenCalledWith("Personal");
    expect(service.findAddressBook).toHaveBeenCalledWith("Work");
    expect(service.moveContacts).toHaveBeenCalledWith("/dav/personal/", "/dav/work/", ["u1"]);
    expect(res.structuredContent).toEqual({
      status: "moved",
      from: "/dav/personal/",
      to: "/dav/work/",
      transferred: [{ uid: "u1" }],
    });
  });

  it("returns the copy's new UID", async () => {
    const service = transferService();
    const res = await callTool(
      "copy_contacts",
      { uids: ["u1"], addressBook: "Personal", targetAddressBook: "Work" },
      service,
    );

    expect(res.structuredContent.status).toBe("copied");
    expect(res.structuredContent.transferred).toEqual([{ uid: "u1", newUid: "new-1" }]);
  });

  it("omits `failed` entirely when everything transferred", async () => {
    const service = transferService();
    const res = await callTool(
      "move_contacts",
      { uids: ["u1"], addressBook: "Personal", targetAddressBook: "Work" },
      service,
    );
    expect(res.structuredContent).not.toHaveProperty("failed");
  });

  it("surfaces partial failures alongside what did transfer", async () => {
    const service = transferService();
    service.moveContacts.mockResolvedValue({
      transferred: [{ uid: "u1" }],
      failed: [{ uid: "u2", message: "Contact u2 not found in the source address book" }],
    });

    const res = await callTool(
      "move_contacts",
      { uids: ["u1", "u2"], addressBook: "Personal", targetAddressBook: "Work" },
      service,
    );

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.transferred).toEqual([{ uid: "u1" }]);
    expect(res.structuredContent.failed).toEqual([
      { uid: "u2", message: "Contact u2 not found in the source address book" },
    ]);
  });

  it("reports a same-book transfer as an error", async () => {
    const service = transferService();
    class Invalid extends Error {
      code = "VALIDATION_FAILED";
    }
    service.moveContacts.mockRejectedValue(
      new Invalid("The source and target address books are the same — pick a different target"),
    );

    const res = await callTool(
      "move_contacts",
      { uids: ["u1"], addressBook: "Work", targetAddressBook: "Work" },
      service,
    );

    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).message).toMatch(/same/);
  });
});

describe("update_contact field clearing", () => {
  const fakeService = () => ({
    listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
    findAddressBook: vi.fn().mockResolvedValue("b"),
    updateContact: vi.fn().mockResolvedValue(undefined),
  });

  it("every optional field in the schema accepts null so it can be cleared", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "update_contact")!;
    const props = (tool.inputSchema as any).properties as Record<string, any>;
    for (const field of UPDATABLE_FIELDS) {
      if (field === "fullName") {
        expect(props.fullName.type, "fullName").toBe("string");
        continue;
      }
      expect(props[field].type, field).toContain("null");
    }
  });

  it("forwards null through to the service rather than dropping it", async () => {
    const service = fakeService();
    await callTool("update_contact", { uid: "u1", note: null, phones: null }, service);
    expect(service.updateContact.mock.calls[0][2]).toEqual({ note: null, phones: null });
  });

  it("exposes the structured-name, org-unit and social-profile fields", () => {
    const tool = CONTACT_TOOLS.find((t) => t.name === "update_contact")!;
    const props = (tool.inputSchema as any).properties as Record<string, any>;
    for (const field of ["middleName", "namePrefix", "nameSuffix", "orgUnits", "socialProfiles"]) {
      expect(props[field], field).toBeDefined();
    }
    expect(props.socialProfiles.items.required).toEqual(["type"]);
  });
});

describe("create_contact extended fields", () => {
  it("forwards name parts, org units and social profiles to the service", async () => {
    const service = {
      listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "x" }]),
      createContact: vi.fn().mockResolvedValue(undefined),
    };
    await callTool(
      "create_contact",
      {
        fullName: "Dr. Ada B. Lovelace Jr.",
        middleName: "B.",
        namePrefix: "Dr.",
        nameSuffix: "Jr.",
        organization: "Acme",
        orgUnits: ["Engineering", "Platform"],
        socialProfiles: [{ type: "twitter", handle: "ada" }],
      },
      service,
    );
    const contact = service.createContact.mock.calls[0][1];
    expect(contact).toMatchObject({
      middleName: "B.",
      namePrefix: "Dr.",
      nameSuffix: "Jr.",
      orgUnits: ["Engineering", "Platform"],
      socialProfiles: [{ type: "twitter", handle: "ada" }],
    });
  });
});

const LOCATED = { bookUrl: "book2", url: "book2/w1.vcf", etag: '"e"', data: "..." };

describe("cross-book lookup when addressBook is omitted", () => {
  const mk = (uid: string) => ({
    uid,
    fullName: uid,
    emails: [],
    phones: [],
    addresses: [],
    urls: [],
    otherProperties: [],
  });
  const twoBooks = () => ({
    listAddressBooks: vi.fn().mockResolvedValue([
      { url: "book1", displayName: "Personal" },
      { url: "book2", displayName: "Work" },
    ]),
    fetchContacts: vi.fn(async (url: string) => (url === "book2" ? [mk("w1")] : [mk("p1")])),
    searchContacts: vi.fn(async (url: string) => (url === "book2" ? [mk("w1")] : [])),
    findContacts: vi.fn(async (url: string) => (url === "book2" ? [mk("w1")] : [])),
    resolveContact: vi.fn().mockResolvedValue({ status: "not_found", message: "no" }),
    locateContact: vi.fn().mockResolvedValue(LOCATED),
    updateContact: vi.fn().mockResolvedValue(undefined),
    deleteContact: vi.fn().mockResolvedValue(undefined),
  });

  it("list_contacts with a query searches each book and merges", async () => {
    const service = twoBooks();
    const res = await callTool("list_contacts", { query: "w" }, service);
    expect(service.searchContacts).toHaveBeenCalledTimes(2);
    expect(res.structuredContent.contacts).toEqual([{ ...mk("w1"), addressBook: "Work" }]);
  });

  it("get_contact finds a contact filed in a later book", async () => {
    const service = twoBooks();
    const res = await callTool("get_contact", { uid: "w1" }, service);
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ ...mk("w1"), addressBook: "Work" });
    // Looked up by UID in every book, so a duplicate is noticed, and no book is read whole.
    expect(service.findContacts.mock.calls.map((c: unknown[]) => c.slice(0, 2))).toEqual([
      ["book1", "w1"],
      ["book2", "w1"],
    ]);
    expect(service.fetchContacts).not.toHaveBeenCalled();
  });

  it("resolve_contact passes every book URL to the service", async () => {
    const service = twoBooks();
    await callTool("resolve_contact", { name: "w" }, service);
    expect(service.resolveContact).toHaveBeenCalledWith(
      [
        { url: "book1", label: "Personal" },
        { url: "book2", label: "Work" },
      ],
      "w",
      { emailType: undefined },
    );
  });

  it("update_contact locates the contact's book first", async () => {
    const service = twoBooks();
    await callTool("update_contact", { uid: "w1", note: "n" }, service);
    expect(service.locateContact).toHaveBeenCalledWith("w1", [
      { url: "book1", label: "Personal" },
      { url: "book2", label: "Work" },
    ]);
    expect(service.updateContact).toHaveBeenCalledWith(
      "book2",
      "w1",
      { note: "n" },
      {
        located: LOCATED,
      },
    );
  });

  it("delete_contact locates the contact's book first", async () => {
    const service = twoBooks();
    await callTool("delete_contact", { uid: "w1" }, service, confirmedCtx);
    expect(service.locateContact).toHaveBeenCalledWith("w1", [
      { url: "book1", label: "Personal" },
      { url: "book2", label: "Work" },
    ]);
    expect(service.deleteContact).toHaveBeenCalledWith("book2", "w1", { located: LOCATED });
  });

  it("does not locate when the account has a single book", async () => {
    const service = twoBooks();
    service.listAddressBooks.mockResolvedValue([{ url: "only", displayName: "Only" }]);
    await callTool("update_contact", { uid: "w1", note: "n" }, service);
    expect(service.locateContact).not.toHaveBeenCalled();
    const [bookUrl, uid, updates, opts] = service.updateContact.mock.calls[0];
    expect([bookUrl, uid, updates]).toEqual(["only", "w1", { note: "n" }]);
    expect(opts?.located).toBeUndefined();
  });

  it("update_contact rejects fullName: null before scanning any book", async () => {
    const service = twoBooks();
    const res = await callTool("update_contact", { uid: "w1", fullName: null }, service);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error).toBe("VALIDATION_FAILED");
    expect(service.locateContact).not.toHaveBeenCalled();
    expect(service.updateContact).not.toHaveBeenCalled();
  });

  it("one unreachable book fails the whole read rather than returning a subset", async () => {
    const service = twoBooks();
    service.fetchContacts.mockImplementation(async (url: string) => {
      if (url === "book2") throw new Error("503 from book2");
      return [mk("p1")];
    });
    const res = await callTool("list_contacts", {}, service);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).message).toContain("book2");
  });

  it("get_contact refuses to guess when two books hold the same UID", async () => {
    const service = twoBooks();
    service.findContacts.mockImplementation(async () => [mk("dup")]);
    const res = await callTool("get_contact", { uid: "dup" }, service);
    expect(res.isError).toBe(true);
    const err = JSON.parse(res.content[0].text);
    expect(err.error).toBe("CONTACT_CONFLICT");
    expect(err.message).toContain("Personal");
    expect(err.message).toContain("Work");
  });
});

describe("list_contacts and groups", () => {
  const mk = (uid: string, kind?: "group") => ({
    uid,
    fullName: uid,
    ...(kind ? { kind, members: [] } : {}),
    emails: [],
    phones: [],
    addresses: [],
    urls: [],
    otherProperties: [],
  });
  const service = () => ({
    listAddressBooks: vi.fn().mockResolvedValue([{ url: "b", displayName: "B" }]),
    fetchContacts: vi.fn().mockResolvedValue([mk("p"), mk("g", "group")]),
  });

  it("hides groups by default", async () => {
    const res = await callTool("list_contacts", {}, service());
    expect(res.structuredContent.contacts.map((c: any) => c.uid)).toEqual(["p"]);
    expect(res.structuredContent.count).toBe(1);
  });

  it("includes groups on request", async () => {
    const res = await callTool("list_contacts", { includeGroups: true }, service());
    expect(res.structuredContent.contacts.map((c: any) => c.uid)).toEqual(["g", "p"]);
  });
});

describe("list_contacts pages", () => {
  const mk = (uid: string, fullName: string, kind?: "group") => ({
    uid,
    fullName,
    ...(kind ? { kind, members: [] } : {}),
    emails: [],
    phones: [],
    addresses: [],
    urls: [],
    otherProperties: [],
  });
  const serviceWith = (...books: Array<Array<ReturnType<typeof mk>>>) => ({
    listAddressBooks: vi
      .fn()
      .mockResolvedValue(books.map((_, i) => ({ url: `${i}`, displayName: `Book ${i}` }))),
    fetchContacts: vi.fn(async (url: string) => [...books[Number(url)]]),
    searchContacts: vi.fn(async (url: string) => [...books[Number(url)]]),
  });
  const many = Array.from({ length: 250 }, (_, i) => mk(`u${i}`, `Person ${1000 - i}`));
  const uids = (res: any) => res.structuredContent.contacts.map((c: any) => c.uid);

  it.each([{}, { query: "person" }])("returns 100 and the total by default (%o)", async (args) => {
    const res = await callTool("list_contacts", args, serviceWith(many));
    expect(res.structuredContent).toMatchObject({ count: 100, total: 250 });
    expect(uids(res)).toHaveLength(100);
  });

  it("reaches every contact once, whatever order the server lists them in", async () => {
    const seen: string[] = [];
    for (let offset = 0; offset < 250; offset += 60) {
      const listed = offset % 120 === 0 ? many : [...many].reverse();
      const res = await callTool("list_contacts", { limit: 60, offset }, serviceWith(listed));
      expect(res.structuredContent.total).toBe(250);
      seen.push(...uids(res));
    }
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
  });

  it("returns everything for a limit above the total, and nothing past the end", async () => {
    const all = await callTool("list_contacts", { limit: 1000 }, serviceWith(many));
    expect(all.structuredContent).toMatchObject({ count: 250, total: 250 });
    const none = await callTool("list_contacts", { offset: 250 }, serviceWith(many));
    expect(none.structuredContent).toEqual({ contacts: [], count: 0, total: 250 });
  });

  it("sorts by name across books, and the same name by UID", async () => {
    const service = serviceWith([mk("2", "bo"), mk("z", "Élan")], [mk("1", "Bo"), mk("a", "Al")]);
    expect(uids(await callTool("list_contacts", {}, service))).toEqual(["a", "1", "2", "z"]);
  });

  it("does not count the groups it leaves out", async () => {
    const service = serviceWith([mk("p", "P"), mk("g", "G", "group")]);
    const res = await callTool("list_contacts", {}, service);
    expect(res.structuredContent).toMatchObject({ count: 1, total: 1 });
  });
});
