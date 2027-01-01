/**
 * GitHub sign-in, end to end: a real MCP client doing its own OAuth over a real
 * socket, a stand-in for the person's browser, and a fake GitHub. The attacks
 * the flow is built against are each tried below.
 */
import { createHash, randomBytes } from "node:crypto";
import { Agent, request as httpRequest } from "node:http";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigurationError } from "../errors.js";
import { type HttpServerHandle, MCP_HTTP_PATH, serveHttp } from "../mcp/http.js";
import {
  type OAuthConfig,
  createOAuthGate,
  loadOAuthConfig,
  ok,
  registerTools,
} from "../mcp/index.js";

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const LOOPBACK = "http://localhost:3118/callback";

const ENV = {
  PIM_MCP_PUBLIC_URL: "https://mail.example.com",
  PIM_MCP_OAUTH_SECRET: "s".repeat(48),
  PIM_MCP_GITHUB_CLIENT_ID: "gh-client",
  PIM_MCP_GITHUB_CLIENT_SECRET: "gh-secret",
  PIM_MCP_GITHUB_ALLOWED_USERS: "Octocat",
};

const handles: HttpServerHandle[] = [];
const clients: Client[] = [];
let github: { id: number; login: string };
let githubCalls: { url: string; body: string }[];
const log = vi.fn();

beforeEach(() => {
  github = { id: 42, login: "octocat" };
  githubCalls = [];
  log.mockClear();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

const fakeGitHub = (async (url: string, init?: RequestInit) => {
  githubCalls.push({ url, body: String(init?.body ?? "") });
  if (url.endsWith("/access_token")) {
    return new URLSearchParams(String(init?.body)).get("code") === "gh-code"
      ? Response.json({ access_token: "gh-token" })
      : Response.json({ error: "bad_verification_code" });
  }
  return Response.json(github);
}) as unknown as typeof fetch;

/** Serves with sign-in on, at an origin the test can actually reach. */
async function start(env: Record<string, string> = {}) {
  // The public URL is part of every token, and the port is not known until the
  // server listens, so a free port is found first.
  const probe = await serveHttp(() => new McpServer({ name: "probe", version: "0" }), {
    host: "127.0.0.1",
    port: 0,
  });
  const port = Number(probe.url.port);
  await probe.close();
  const config = loadOAuthConfig({
    ...ENV,
    PIM_MCP_PUBLIC_URL: `http://127.0.0.1:${port}`,
    ...env,
  }) as OAuthConfig;
  const handle = await serveHttp(
    () => {
      const server = new McpServer({ name: "oauth-test", version: "0.0.0" });
      registerTools(
        server,
        [
          {
            name: "whoami",
            title: "Who am I",
            description: "Names the caller.",
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
            inputSchema: { type: "object", properties: {} },
            handler: async (_args, _service, ctx) => ok(String(ctx.http?.authInfo?.extra?.login)),
          },
        ],
        {},
      );
      return server;
    },
    {
      host: "127.0.0.1",
      port,
      auth: createOAuthGate(config, {
        name: "mail",
        mcpPath: MCP_HTTP_PATH,
        log,
        fetch: fakeGitHub,
      }),
    },
  );
  handles.push(handle);
  return { base: handle.url.origin, mcp: handle.url };
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

const post = (url: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", body: new URLSearchParams(form), headers, redirect: "manual" });

const get = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { headers, redirect: "manual" });

async function register(base: string, redirectUris: unknown = [CLAUDE]) {
  const response = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: redirectUris, client_name: "Claude" }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

function authorizeUrl(base: string, params: Record<string, string>) {
  const url = new URL("/authorize", base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

/** Opens the sign-in page; what a browser keeps from it. */
async function openPage(url: string) {
  const response = await get(url);
  const html = await response.text();
  return {
    response,
    html,
    cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
    request: /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "",
  };
}

/** Goes through the page and GitHub; resolves with the final answer. */
async function browse(url: string, githubAnswer = "code=gh-code") {
  const base = new URL(url).origin;
  const page = await openPage(url);
  const toGitHub = await post(
    `${base}/authorize`,
    { request: page.request },
    { cookie: page.cookie },
  );
  const github = new URL(toGitHub.headers.get("location") as string);
  const callback = `${base}/auth/github/callback?${githubAnswer}&state=${github.searchParams.get("state")}`;
  return { page, github, callback, done: await get(callback, { cookie: page.cookie }) };
}

/** A whole sign-in by hand, up to the code. */
async function signIn(base: string, redirectUri = CLAUDE) {
  const { body } = await register(base, [redirectUri]);
  const { verifier, challenge } = pkce();
  const { done } = await browse(
    authorizeUrl(base, {
      client_id: body.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "client-state",
      resource: `${base}/mcp`,
    }),
  );
  const back = new URL(done.headers.get("location") as string);
  const exchange = {
    grant_type: "authorization_code",
    client_id: body.client_id,
    redirect_uri: redirectUri,
    code: back.searchParams.get("code") as string,
    code_verifier: verifier,
  };
  return { back, exchange, clientId: body.client_id };
}

async function tokens(base: string, form: Record<string, string>) {
  const response = await post(`${base}/token`, form);
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

const callMcp = async (mcp: URL, accessToken?: string) => {
  const response = await fetch(mcp, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "raw", version: "0" },
      },
    }),
  });
  await response.body?.cancel();
  return response;
};

describe.each(["legacy", "modern"] as const)("a client signing in (%s era)", (era) => {
  it("discovers, registers, signs in and calls a tool", async () => {
    const { mcp } = await start();
    let wentTo: URL | undefined;
    const saved: Record<string, any> = {};
    const provider: OAuthClientProvider = {
      redirectUrl: LOOPBACK,
      clientMetadata: { redirect_uris: [LOOPBACK], client_name: "Test client" },
      clientInformation: () => saved.client,
      saveClientInformation: (value) => {
        saved.client = value;
      },
      tokens: () => saved.tokens,
      saveTokens: (value) => {
        saved.tokens = value;
      },
      redirectToAuthorization: (url) => {
        wentTo = url;
      },
      saveCodeVerifier: (value) => {
        saved.verifier = value;
      },
      codeVerifier: () => saved.verifier,
    };
    const newClient = () =>
      new Client(
        { name: "oauth-client", version: "0" },
        { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
      );

    const first = new StreamableHTTPClientTransport(mcp, { authProvider: provider });
    await expect(newClient().connect(first)).rejects.toThrow(UnauthorizedError);

    const { done } = await browse((wentTo as URL).href);
    const back = new URL(done.headers.get("location") as string);
    await first.finishAuth(back.searchParams);

    const client = newClient();
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(mcp, { authProvider: provider }));
    const result = await client.callTool({ name: "whoami", arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: "octocat" }]);
  });
});

describe("the MCP endpoint", () => {
  it("answers 401 with a pointer to its metadata, which leads to the sign-in routes", async () => {
    const { base, mcp } = await start();
    const response = await callMcp(mcp);
    expect(response.status).toBe(401);
    const pointer = /resource_metadata="([^"]+)"/.exec(
      response.headers.get("www-authenticate") ?? "",
    )?.[1];
    expect(pointer).toBe(`${base}/.well-known/oauth-protected-resource/mcp`);

    const resource = await (await get(pointer as string)).json();
    expect(resource).toMatchObject({ resource: mcp.href, authorization_servers: [base] });
    const server = await (await get(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(server).toMatchObject({
      issuer: base,
      registration_endpoint: `${base}/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("keeps the health probe open and refuses a made-up token", async () => {
    const { base, mcp } = await start();
    expect((await get(`${base}/healthz`)).status).toBe(200);
    expect((await callMcp(mcp, "made-up")).status).toBe(401);
  });

  it("takes only access tokens, not the other values it hands out", async () => {
    const { base, mcp } = await start();
    const { exchange, clientId } = await signIn(base);
    const { body } = await tokens(base, exchange);
    expect((await callMcp(mcp, body.access_token)).status).toBe(200);
    for (const other of [body.refresh_token, exchange.code, clientId]) {
      expect((await callMcp(mcp, other)).status).toBe(401);
    }
  });

  it("refuses a token from another server with the same secret", async () => {
    const one = await start();
    const two = await start();
    const { exchange } = await signIn(one.base);
    const { body } = await tokens(one.base, exchange);
    expect((await callMcp(two.mcp, body.access_token)).status).toBe(401);
  });

  it("keeps a session to the account that opened it", async () => {
    const { base, mcp } = await start({ PIM_MCP_GITHUB_ALLOWED_USERS: "octocat,hubot" });
    const mine = await tokens(base, (await signIn(base)).exchange);
    github = { id: 43, login: "hubot" };
    const theirs = await tokens(base, (await signIn(base)).exchange);
    const session = (await callMcp(mcp, mine.body.access_token)).headers.get("mcp-session-id");

    const ping = async (accessToken: string) => {
      const response = await fetch(mcp, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${accessToken}`,
          "mcp-session-id": session as string,
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      });
      await response.body?.cancel();
      return response.status;
    };
    expect(await ping(theirs.body.access_token)).toBe(404);
    expect(await ping(mine.body.access_token)).toBe(200);
  });
});

describe("a refused request with a large body", () => {
  it.each(["/mcp", "/token", "/register", "/authorize", "/nope"])(
    "leaves the connection usable on %s",
    async (path) => {
      const { base } = await start();
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const send = (to: string, method: string, body = "") =>
        new Promise<{ status?: number; reused: boolean }>((resolve, reject) => {
          const req = httpRequest(`${base}${to}`, { agent, method }, (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, reused: req.reusedSocket }));
          });
          req.on("error", reject);
          req.setTimeout(2000, () => req.destroy(new Error("hung")));
          req.end(body);
        });
      expect((await send(path, "POST", "x".repeat(500_000))).status).toBeGreaterThanOrEqual(400);
      expect(await send("/healthz", "GET")).toEqual({ status: 200, reused: true });
      agent.destroy();
    },
  );
});

describe("who gets in", () => {
  it("sends the person back to the client with a code, its state and the issuer", async () => {
    const { base } = await start();
    const { back } = await signIn(base);
    expect(back.origin + back.pathname).toBe(CLAUDE);
    expect(back.searchParams.get("state")).toBe("client-state");
    expect(back.searchParams.get("iss")).toBe(base);
    expect(log).toHaveBeenCalledWith(
      'Signed in GitHub user octocat (id 42) for app "Claude", returning to claude.ai',
    );
  });

  it("gives an account that is not on the list no code", async () => {
    const { base } = await start();
    github = { id: 666, login: "mallory" };
    const { body } = await register(base);
    const { done } = await browse(
      authorizeUrl(base, {
        client_id: body.client_id,
        redirect_uri: CLAUDE,
        response_type: "code",
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
      }),
    );
    expect(done.status).toBe(403);
    expect(done.headers.get("location")).toBeNull();
    expect(await done.text()).toContain("mallory");
  });

  it("matches an account id whatever the username, and not a username that looks like one", async () => {
    const { base } = await start({ PIM_MCP_GITHUB_ALLOWED_USERS: "id:42" });
    github = { id: 42, login: "renamed" };
    expect((await signIn(base)).back.searchParams.get("code")).toBeTruthy();
    github = { id: 7, login: "42" };
    await expect(signIn(base)).rejects.toThrow();
  });

  it("asks GitHub for no scopes and proves the exchange with its own PKCE", async () => {
    const { base } = await start();
    const { body } = await register(base);
    const { github: url } = await browse(
      authorizeUrl(base, {
        client_id: body.client_id,
        redirect_uri: CLAUDE,
        response_type: "code",
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
      }),
    );
    expect(url.searchParams.get("scope")).toBeNull();
    const sent = new URLSearchParams(githubCalls[0].body);
    expect(
      createHash("sha256")
        .update(sent.get("code_verifier") as string)
        .digest("base64url"),
    ).toBe(url.searchParams.get("code_challenge"));
  });

  it.each([
    ["error=access_denied", "access_denied"],
    ["code=wrong", "server_error"],
  ])("tells the client when GitHub answers %s", async (answer, error) => {
    const { base } = await start();
    const { body } = await register(base);
    const { done } = await browse(
      authorizeUrl(base, {
        client_id: body.client_id,
        redirect_uri: CLAUDE,
        response_type: "code",
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
      }),
      answer,
    );
    const back = new URL(done.headers.get("location") as string);
    expect(back.searchParams.get("error")).toBe(error);
    expect(back.searchParams.get("code")).toBeNull();
  });
});

describe("the sign-in page", () => {
  const request = (clientId: string, extra: Record<string, string> = {}) => ({
    client_id: clientId,
    redirect_uri: CLAUDE,
    response_type: "code",
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
    ...extra,
  });

  it("names the app and where it returns to, and cannot be framed", async () => {
    const { base } = await start();
    const { body } = await register(base);
    const { html, response } = await openPage(authorizeUrl(base, request(body.client_id)));
    expect(html).toContain("Claude");
    expect(html).toContain("claude.ai");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("set-cookie")).toMatch(/^__Host-.*Secure; HttpOnly; SameSite=Lax$/);
  });

  it("escapes the name an app gives itself", async () => {
    const { base } = await start();
    const response = await fetch(`${base}/register`, {
      method: "POST",
      body: JSON.stringify({ redirect_uris: [CLAUDE], client_name: "<script>alert(1)</script>" }),
    });
    const { client_id } = (await response.json()) as { client_id: string };
    const { html } = await openPage(authorizeUrl(base, request(client_id)));
    expect(html).not.toContain("<script>");
  });

  it("does not continue, or finish, in a browser that did not open it", async () => {
    const { base } = await start();
    const { body } = await register(base);
    const url = authorizeUrl(base, request(body.client_id));
    const attacker = await openPage(url);
    const victim = await openPage(url);

    const forged = await post(
      `${base}/authorize`,
      { request: attacker.request },
      { cookie: victim.cookie },
    );
    expect(forged.status).toBe(400);
    expect((await post(`${base}/authorize`, { request: attacker.request })).status).toBe(400);

    const { callback } = await browse(url);
    expect((await get(callback, { cookie: victim.cookie })).status).toBe(400);
    expect((await get(callback)).status).toBe(400);
  });

  it("expires after ten minutes", async () => {
    const { base } = await start();
    const { body } = await register(base);
    const page = await openPage(authorizeUrl(base, request(body.client_id)));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
    const late = await post(
      `${base}/authorize`,
      { request: page.request },
      { cookie: page.cookie },
    );
    expect(late.status).toBe(400);
  });

  it("never redirects to an address the app did not register", async () => {
    const { base } = await start();
    const { body } = await register(base);
    for (const redirect_uri of ["https://evil.example/cb", `${CLAUDE}/x`, LOOPBACK]) {
      const response = await get(authorizeUrl(base, request(body.client_id, { redirect_uri })));
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
    expect((await get(authorizeUrl(base, request("forged")))).status).toBe(400);
  });

  it("lets a loopback app come back on another port", async () => {
    const { base } = await start();
    const { body } = await register(base, ["http://localhost/callback"]);
    const response = await get(
      authorizeUrl(base, request(body.client_id, { redirect_uri: LOOPBACK })),
    );
    expect(response.status).toBe(200);
  });

  it.each([
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ code_challenge: "" }, "invalid_request"],
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ resource: "https://other.example/mcp" }, "invalid_target"],
  ])("refuses %j", async (extra, error) => {
    const { base } = await start();
    const { body } = await register(base);
    const response = await get(authorizeUrl(base, request(body.client_id, extra)));
    const back = new URL(response.headers.get("location") as string);
    expect(back.searchParams.get("error")).toBe(error);
  });
});

describe("registration", () => {
  it.each([
    [["https://evil.example/cb"]],
    [[CLAUDE, "https://evil.example/cb"]],
    [["http://localhost.evil.example/cb"]],
    [["http://user@localhost/cb"]],
    [["javascript:alert(1)"]],
    [[]],
    ["https://claude.ai/api/mcp/auth_callback"],
    [[7]],
  ])("refuses %j", async (uris) => {
    const { base } = await start();
    const { status, body } = await register(base, uris);
    expect(status).toBe(400);
    expect(body.error).toBe("invalid_redirect_uri");
  });

  it("admits a configured callback", async () => {
    const extra = "https://chat.example/callback";
    const { base } = await start({ PIM_MCP_OAUTH_REDIRECT_URIS: extra });
    expect((await register(base, [extra])).status).toBe(201);
  });

  it("survives junk and oversized bodies", async () => {
    const { base } = await start();
    const send = async (body: string) =>
      (await fetch(`${base}/register`, { method: "POST", body })).status;
    expect(await send("not json")).toBe(400);
    expect(await send("null")).toBe(400);
    expect(await send("x".repeat(40_000))).toBe(413);
  });
});

describe("tokens", () => {
  it("needs the right verifier, client, address and resource for a code", async () => {
    const { base } = await start();
    const { exchange } = await signIn(base);
    const other = (await register(base)).body.client_id;
    const mistakes: Record<string, string>[] = [
      { code_verifier: pkce().verifier },
      { client_id: other },
      { redirect_uri: LOOPBACK },
      { resource: "https://other.example/mcp" },
    ];
    for (const wrong of mistakes) {
      expect((await tokens(base, { ...exchange, ...wrong })).status).toBe(400);
    }
    expect((await tokens(base, exchange)).status).toBe(200);
  });

  it("revokes what a code gave out when the code is used again", async () => {
    const { base, mcp } = await start();
    const { exchange } = await signIn(base);
    const { body } = await tokens(base, exchange);
    expect((await tokens(base, exchange)).body.error).toBe("invalid_grant");
    expect((await callMcp(mcp, body.access_token)).status).toBe(401);
  });

  it("expires codes after a minute and access tokens after an hour", async () => {
    const { base, mcp } = await start();
    const first = await signIn(base);
    const { body } = await tokens(base, (await signIn(base)).exchange);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    expect((await tokens(base, first.exchange)).status).toBe(400);
    expect((await callMcp(mcp, body.access_token)).status).toBe(200);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect((await callMcp(mcp, body.access_token)).status).toBe(401);
  });

  it("rotates refresh tokens, forgives a quick retry and revokes on later reuse", async () => {
    const { base, mcp } = await start();
    const { exchange, clientId } = await signIn(base);
    const first = (await tokens(base, exchange)).body;
    const refresh = (refresh_token: string, client_id = clientId) =>
      tokens(base, { grant_type: "refresh_token", client_id, refresh_token });

    const second = await refresh(first.refresh_token);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.refresh_token);
    expect((await refresh(first.refresh_token)).status).toBe(200);
    expect(
      (await refresh(second.body.refresh_token, (await register(base)).body.client_id)).body.error,
    ).toBe("invalid_grant");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    expect((await refresh(first.refresh_token)).body.error).toBe("invalid_grant");
    expect((await refresh(second.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await callMcp(mcp, second.body.access_token)).status).toBe(401);
  });

  it("stop working for an account taken off the list", async () => {
    const before = loadOAuthConfig(ENV) as OAuthConfig;
    const gate = (config: OAuthConfig) =>
      createOAuthGate(config, { name: "mail", mcpPath: "/mcp", fetch: fakeGitHub });
    const call = async (g: ReturnType<typeof gate>, path: string, init?: RequestInit) =>
      (await g.route(new Request(`http://localhost${path}`, init))) as Response;
    const form = (values: Record<string, string>, cookie = "") => ({
      method: "POST",
      body: new URLSearchParams(values),
      headers: { cookie },
    });

    const one = gate(before);
    const { client_id } = (await (
      await call(one, "/register", {
        method: "POST",
        body: JSON.stringify({ redirect_uris: [CLAUDE] }),
      })
    ).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      client_id,
      redirect_uri: CLAUDE,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const page = await call(one, `/authorize?${query}`);
    const cookie = (page.headers.get("set-cookie") as string).split(";")[0];
    const request = /name="request" value="([^"]+)"/.exec(await page.text())?.[1] as string;
    const toGitHub = await call(one, "/authorize", form({ request }, cookie));
    const state = new URL(toGitHub.headers.get("location") as string).searchParams.get("state");
    const back = await call(one, `/auth/github/callback?code=gh-code&state=${state}`, {
      headers: { cookie },
    });
    const code = new URL(back.headers.get("location") as string).searchParams.get("code") as string;
    const issued = (await (
      await call(
        one,
        "/token",
        form({ grant_type: "authorization_code", client_id, code, code_verifier: verifier }),
      )
    ).json()) as Record<string, string>;

    const bearer = new Request("http://localhost/mcp", {
      headers: { authorization: `Bearer ${issued.access_token}` },
    });
    expect(await one.authenticate(bearer)).not.toBeInstanceOf(Response);

    // The same server after a restart with the list changed.
    const two = gate({ ...before, allowedUsers: ["hubot"] });
    expect(await two.authenticate(bearer)).toBeInstanceOf(Response);
    const refreshed = await call(
      two,
      "/token",
      form({ grant_type: "refresh_token", client_id, refresh_token: issued.refresh_token }),
    );
    expect(refreshed.status).toBe(400);
  });
});

describe("loadOAuthConfig", () => {
  it("is off when nothing is set", () => {
    expect(loadOAuthConfig({ PIM_MCP_TRANSPORT: "http" })).toBeUndefined();
  });

  it("reads a full set", () => {
    expect(loadOAuthConfig(ENV)).toMatchObject({
      allowedUsers: ["octocat"],
      githubClientId: "gh-client",
      redirectUris: [],
    });
  });

  it.each(Object.keys(ENV))("refuses to run with %s blank or missing", (name) => {
    expect(() => loadOAuthConfig({ ...ENV, [name]: " " })).toThrow(name);
    expect(() => loadOAuthConfig({ ...ENV, [name]: undefined })).toThrow(name);
  });

  it("treats blank settings as intended, not as off", () => {
    expect(() => loadOAuthConfig({ PIM_MCP_GITHUB_CLIENT_SECRET: "" })).toThrow(ConfigurationError);
  });

  it.each([
    ["PIM_MCP_PUBLIC_URL", "http://mail.example.com"],
    ["PIM_MCP_PUBLIC_URL", "https://mail.example.com/mcp"],
    ["PIM_MCP_PUBLIC_URL", "mail.example.com"],
    ["PIM_MCP_OAUTH_SECRET", "short"],
    ["PIM_MCP_GITHUB_ALLOWED_USERS", "*"],
    ["PIM_MCP_GITHUB_ALLOWED_USERS", ","],
    ["PIM_MCP_OAUTH_REDIRECT_URIS", "http://chat.example/cb"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadOAuthConfig({ ...ENV, [name]: value })).toThrow(ConfigurationError);
  });
});
