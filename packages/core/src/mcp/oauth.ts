import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AuthInfo,
  type AuthMetadataOptions,
  OAuthError,
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  oauthMetadataResponse,
  requireBearerAuth,
} from "@modelcontextprotocol/server";
import { ConfigurationError } from "../errors.js";
import { consentPage, messagePage } from "./oauthPages.js";
import { Sealer } from "./sealed.js";

/**
 * Optional sign-in for the HTTP transport.
 *
 * The server is its own OAuth 2.1 authorization server towards the MCP client,
 * and a GitHub OAuth app towards GitHub, which only answers "who is this?".
 * Nobody can sign up: a GitHub account on the allowlist gets in, and everyone
 * who gets in uses the one set of mail or DAV credentials the server runs with.
 *
 * Nothing is stored. Client ids, codes and tokens are sealed values (see
 * {@link Sealer}) that carry what they stand for. What cannot be sealed, which
 * codes and refresh tokens were already used, is kept in memory until they
 * would have expired, so a restart forgets it. Changing the secret signs
 * everyone out.
 */

export interface OAuthConfig {
  /** Origin the server is reached at, e.g. `https://email-mcp.example.com`. Also the issuer. */
  publicUrl: URL;
  /** Seals everything the server hands out. */
  secret: string;
  githubClientId: string;
  githubClientSecret: string;
  /** GitHub usernames, lower-cased, or `id:<number>` for an account id. */
  allowedUsers: string[];
  /** Redirect URIs clients may use besides Claude's and loopback addresses. */
  redirectUris: string[];
}

const REQUIRED = [
  "PIM_MCP_PUBLIC_URL",
  "PIM_MCP_OAUTH_SECRET",
  "PIM_MCP_GITHUB_CLIENT_ID",
  "PIM_MCP_GITHUB_CLIENT_SECRET",
  "PIM_MCP_GITHUB_ALLOWED_USERS",
] as const;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const MIN_SECRET_LENGTH = 32;

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseUrl(value: string): URL | undefined {
  return URL.canParse(value) ? new URL(value) : undefined;
}

/**
 * Reads the sign-in settings from the environment; `undefined` when there are none.
 *
 * Any one of them, even blank, means sign-in was intended. An incomplete set is
 * then an error rather than a server that quietly runs open.
 */
export function loadOAuthConfig(
  env: Record<string, string | undefined> = process.env,
): OAuthConfig | undefined {
  const names = [...REQUIRED, "PIM_MCP_OAUTH_REDIRECT_URIS"];
  if (names.every((name) => env[name] === undefined)) return undefined;

  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new ConfigurationError(
      `GitHub sign-in is partly configured. Set ${missing.join(", ")}, or remove every sign-in variable to run without it.`,
    );
  }
  const read = (name: (typeof REQUIRED)[number]) => (env[name] as string).trim();

  const publicUrl = parseUrl(read("PIM_MCP_PUBLIC_URL"));
  if (
    !publicUrl ||
    publicUrl.href !== `${publicUrl.origin}/` ||
    !(
      publicUrl.protocol === "https:" ||
      (publicUrl.protocol === "http:" && LOOPBACK_HOSTS.has(publicUrl.hostname))
    )
  ) {
    throw new ConfigurationError(
      "PIM_MCP_PUBLIC_URL must be an https:// address with no path, such as https://email-mcp.example.com",
    );
  }

  const secret = read("PIM_MCP_OAUTH_SECRET");
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new ConfigurationError(
      `PIM_MCP_OAUTH_SECRET must be at least ${MIN_SECRET_LENGTH} random characters (openssl rand -base64 48)`,
    );
  }

  const allowedUsers = list(env.PIM_MCP_GITHUB_ALLOWED_USERS).map((user) => user.toLowerCase());
  const badUser = allowedUsers.find((user) => !/^(id:\d+|[a-z\d][a-z\d_-]*)$/.test(user));
  if (badUser !== undefined || allowedUsers.length === 0) {
    throw new ConfigurationError(
      `PIM_MCP_GITHUB_ALLOWED_USERS must list GitHub usernames or id:<number>, got "${badUser ?? ""}"`,
    );
  }

  const redirectUris = list(env.PIM_MCP_OAUTH_REDIRECT_URIS);
  const badUri = redirectUris.find((uri) => parseUrl(uri)?.protocol !== "https:");
  if (badUri !== undefined) {
    throw new ConfigurationError(
      `PIM_MCP_OAUTH_REDIRECT_URIS must list https:// addresses, got "${badUri}"`,
    );
  }

  return {
    publicUrl,
    secret,
    githubClientId: read("PIM_MCP_GITHUB_CLIENT_ID"),
    githubClientSecret: read("PIM_MCP_GITHUB_CLIENT_SECRET"),
    allowedUsers,
    redirectUris,
  };
}

/** The sign-in layer in front of the MCP endpoint. */
export interface OAuthGate {
  /** Answers the discovery and sign-in routes; `undefined` for any other path. */
  route: (request: Request) => Promise<Response | undefined>;
  /** The caller behind a request's access token, or the challenge to answer with. */
  authenticate: (request: Request) => Promise<AuthInfo | Response>;
}

export interface OAuthGateOptions {
  /** Shown on the sign-in page, e.g. `email-mcp`. */
  name: string;
  /** Path of the MCP endpoint, which makes up the protected resource's URL. */
  mcpPath: string;
  log?: (message: string) => void;
  /** Replaced in tests, which have no GitHub. */
  fetch?: typeof fetch;
}

const CLAUDE_CALLBACKS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

export const GITHUB_CALLBACK_PATH = "/auth/github/callback";
const COOKIE = "__Host-pim-mcp-signin";

const MINUTE = 60_000;
const SIGN_IN_MS = 10 * MINUTE;
const CODE_MS = MINUTE;
const ACCESS_MS = 60 * MINUTE;
const REFRESH_MS = 30 * 24 * 60 * MINUTE;
/** How long a used refresh token still works, for a client that lost the answer and retries. */
const REFRESH_RETRY_MS = MINUTE;
const GITHUB_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_STATE_LENGTH = 2048;

interface SealedClient {
  redirectUris: string[];
  name: string;
}

interface Expiring {
  exp: number;
}

/** An authorization request, carried through the consent page and GitHub and back. */
interface SignIn extends Expiring {
  clientKey: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  state?: string;
  /** Hash of the cookie of the browser that opened the page. */
  browser: string;
  /** PKCE verifier for GitHub; set once the person has continued. */
  githubVerifier?: string;
}

interface Grant extends Expiring {
  /** Shared by every token that descends from one sign-in, so they can be revoked together. */
  family: string;
  id: string;
  clientKey: string;
  userId: number;
  login: string;
}

interface CodeGrant extends Grant {
  redirectUri: string;
  challenge: string;
}

const random = () => randomBytes(32).toString("base64url");
const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");
const seconds = (ms: number) => Math.floor(ms / 1000);

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isLoopback(url: URL): boolean {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** Equal, or equal but for the port on a loopback address, which native apps pick per run. */
function sameRedirect(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const a = parseUrl(registered);
  const b = parseUrl(requested);
  if (!a || !b || !isLoopback(a) || !isLoopback(b)) return false;
  a.port = "";
  b.port = "";
  return a.href === b.href;
}

function json(status: number, body: object): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function oauthFailure(error: string, description: string, status = 400): Response {
  return json(status, { error, error_description: description });
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}

/** The body as text, or `undefined` once it passes the limit. These routes take anyone's requests. */
async function readBody(request: Request): Promise<string | undefined> {
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Ids that stop mattering at a known time. */
class ExpiringIds {
  private readonly entries = new Map<string, { at: number; until: number }>();

  add(id: string, until: number): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.until <= now) this.entries.delete(key);
    if (!this.entries.has(id)) this.entries.set(id, { at: now, until });
  }

  /** When the id was first added, or `undefined`. */
  addedAt(id: string): number | undefined {
    return this.entries.get(id)?.at;
  }
}

export function createOAuthGate(config: OAuthConfig, options: OAuthGateOptions): OAuthGate {
  const { origin } = config.publicUrl;
  const issuer = origin;
  const resource = new URL(options.mcpPath, origin);
  const sealer = new Sealer(config.secret, origin);
  const callFetch = options.fetch ?? fetch;
  const log = options.log ?? (() => {});
  const allowedRedirects = new Set([...CLAUDE_CALLBACKS, ...config.redirectUris]);
  const allowedUsers = new Set(config.allowedUsers);

  const usedCodes = new ExpiringIds();
  const usedRefreshTokens = new ExpiringIds();
  const revokedFamilies = new ExpiringIds();

  const metadata: AuthMetadataOptions = {
    oauthMetadata: {
      issuer,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    },
    resourceServerUrl: resource,
    resourceName: options.name,
  };
  // Throws on an unusable issuer now rather than on the first request.
  buildOAuthProtectedResourceMetadata(metadata);

  const open = <T extends Expiring>(kind: string, sealed: string | null): T | undefined => {
    const value = sealed ? sealer.open<T>(kind, sealed) : undefined;
    return value && value.exp > Date.now() ? value : undefined;
  };

  const isAllowed = (user: { userId: number; login: string }) =>
    allowedUsers.has(`id:${user.userId}`) || allowedUsers.has(user.login.toLowerCase());

  const isLive = (grant: Grant) =>
    isAllowed(grant) && revokedFamilies.addedAt(grant.family) === undefined;

  const revoke = (grant: Grant, why: string) => {
    revokedFamilies.add(grant.family, Date.now() + REFRESH_MS);
    log(`Signed out one connection of GitHub user ${grant.login}: ${why}`);
  };

  const readCookie = (request: Request): string | undefined => {
    for (const part of (request.headers.get("cookie") ?? "").split(";")) {
      const [name, value] = part.trim().split("=", 2);
      if (name === COOKIE && /^[\w-]{43}$/.test(value ?? "")) return value;
    }
    return undefined;
  };

  /** Whether this is the browser that opened the sign-in page. */
  const isSameBrowser = (request: Request, signIn: SignIn) => {
    const cookie = readCookie(request);
    return cookie !== undefined && same(sha256(cookie), signIn.browser);
  };

  const returnToClient = (
    to: { redirectUri: string; state?: string },
    params: Record<string, string>,
  ): Response => {
    const url = new URL(to.redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (to.state !== undefined) url.searchParams.set("state", to.state);
    url.searchParams.set("iss", issuer);
    return redirect(url.href);
  };

  const register = async (request: Request): Promise<Response> => {
    const body = await readBody(request);
    if (body === undefined) return oauthFailure("invalid_client_metadata", "Too large.", 413);
    let input: { redirect_uris?: unknown; client_name?: unknown } | null;
    try {
      input = JSON.parse(body);
    } catch {
      return oauthFailure("invalid_client_metadata", "The body must be JSON.");
    }

    const redirectUris = input?.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
      return oauthFailure("invalid_redirect_uri", "redirect_uris must list 1 to 10 addresses.");
    }
    for (const uri of redirectUris) {
      const url = typeof uri === "string" && uri.length <= 500 ? parseUrl(uri) : undefined;
      const known =
        url &&
        (allowedRedirects.has(uri) ||
          (isLoopback(url) && !url.hash && !url.username && !url.password));
      if (!known) {
        return oauthFailure(
          "invalid_redirect_uri",
          "This server only accepts known clients: Claude, and apps on your own computer.",
        );
      }
    }

    const rawName = typeof input?.client_name === "string" ? input.client_name : "";
    const name =
      rawName
        .replace(/[\p{C}\p{Z}\s]+/gu, " ")
        .trim()
        .slice(0, 80) || "Unnamed app";
    const client: SealedClient = { redirectUris, name };
    return json(201, {
      client_id: sealer.seal("client", client),
      client_id_issued_at: seconds(Date.now()),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  };

  const showConsent = (request: Request): Response => {
    const params = new URL(request.url).searchParams;
    const clientId = params.get("client_id") ?? "";
    const client = sealer.open<SealedClient>("client", clientId);
    if (!client) {
      return messagePage(
        400,
        "This app is not registered",
        "The server does not recognise the app. Remove the connection in the app and add it again.",
      );
    }
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!client.redirectUris.some((uri) => sameRedirect(uri, redirectUri))) {
      // Never redirected: the address is the part that cannot be trusted.
      return messagePage(
        400,
        "Wrong return address",
        "The app asked to return to an address it did not register.",
      );
    }

    const state = params.get("state") ?? undefined;
    const refuse = (error: string, description: string) =>
      returnToClient({ redirectUri, state }, { error, error_description: description });
    if (state && state.length > MAX_STATE_LENGTH) {
      return messagePage(400, "Sign-in cannot continue", "The app's request is too long.");
    }
    if (params.get("response_type") !== "code") {
      return refuse("unsupported_response_type", "response_type must be code.");
    }
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) {
      return refuse("invalid_request", "PKCE with S256 is required.");
    }
    if (!isThisResource(params)) {
      return refuse("invalid_target", `This server only issues tokens for ${resource.href}.`);
    }

    // Reused when present, so two sign-ins open side by side both finish.
    const cookie = readCookie(request) ?? random();
    const signIn: SignIn = {
      exp: Date.now() + SIGN_IN_MS,
      clientKey: sha256(clientId),
      clientName: client.name,
      redirectUri,
      challenge,
      state,
      browser: sha256(cookie),
    };
    const target = new URL(redirectUri);
    const response = consentPage({
      serverName: options.name,
      clientName: client.name,
      redirectUri: target,
      loopback: isLoopback(target),
      request: sealer.seal("consent", signIn),
      action: "/authorize",
    });
    response.headers.set(
      "set-cookie",
      `${COOKIE}=${cookie}; Path=/; Max-Age=${seconds(SIGN_IN_MS)}; Secure; HttpOnly; SameSite=Lax`,
    );
    return response;
  };

  const isThisResource = (params: URLSearchParams) =>
    params.getAll("resource").every((value) => parseUrl(value)?.href === resource.href);

  const expired = () =>
    messagePage(
      400,
      "This sign-in has expired",
      "It took longer than 10 minutes, or was started in another browser. Go back to the app and connect again.",
    );

  const continueToGitHub = async (request: Request): Promise<Response> => {
    const form = new URLSearchParams((await readBody(request)) ?? "");
    const signIn = open<SignIn>("consent", form.get("request"));
    if (!signIn || !isSameBrowser(request, signIn)) return expired();

    const githubVerifier = random();
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", config.githubClientId);
    url.searchParams.set("redirect_uri", `${origin}${GITHUB_CALLBACK_PATH}`);
    url.searchParams.set("state", sealer.seal("github", { ...signIn, githubVerifier }));
    url.searchParams.set("code_challenge", sha256(githubVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("allow_signup", "false");
    return redirect(url.href);
  };

  const identify = async (code: string, verifier: string) => {
    const signal = AbortSignal.timeout(GITHUB_TIMEOUT_MS);
    const tokenResponse = await callFetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({
        client_id: config.githubClientId,
        client_secret: config.githubClientSecret,
        code,
        redirect_uri: `${origin}${GITHUB_CALLBACK_PATH}`,
        code_verifier: verifier,
      }),
      signal,
    });
    const token = (await tokenResponse.json()) as { access_token?: unknown; error?: unknown };
    if (typeof token.access_token !== "string") {
      throw new Error(`GitHub refused the code (${String(token.error ?? tokenResponse.status)})`);
    }

    const userResponse = await callFetch("https://api.github.com/user", {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token.access_token}`,
        "user-agent": "pim-mcp",
      },
      signal,
    });
    if (!userResponse.ok) throw new Error(`GitHub answered ${userResponse.status} for the user`);
    const user = (await userResponse.json()) as { id?: unknown; login?: unknown };
    if (!Number.isSafeInteger(user.id) || typeof user.login !== "string" || !user.login) {
      throw new Error("GitHub's answer names no user");
    }
    return { userId: user.id as number, login: user.login };
  };

  const finishSignIn = async (request: Request): Promise<Response> => {
    const params = new URL(request.url).searchParams;
    const signIn = open<SignIn>("github", params.get("state"));
    if (!signIn?.githubVerifier || !isSameBrowser(request, signIn)) return expired();

    const code = params.get("code");
    if (!code) {
      return returnToClient(signIn, {
        error: params.get("error") === "access_denied" ? "access_denied" : "server_error",
        error_description: "GitHub did not complete the sign-in.",
      });
    }

    let user: { userId: number; login: string };
    try {
      user = await identify(code, signIn.githubVerifier);
    } catch (error) {
      log(`GitHub sign-in failed: ${(error as Error).message}`);
      return returnToClient(signIn, {
        error: "server_error",
        error_description: "GitHub sign-in failed. Try again.",
      });
    }

    if (!isAllowed(user)) {
      log(`Refused GitHub user ${user.login} (id ${user.userId}): not on the allowlist`);
      return messagePage(
        403,
        "This account has no access",
        `You are signed in to GitHub as ${user.login}, which is not allowed on this server. To use another account, sign out of GitHub and connect again.`,
      );
    }

    log(
      `Signed in GitHub user ${user.login} (id ${user.userId}) for app "${signIn.clientName}", returning to ${new URL(signIn.redirectUri).host}`,
    );
    const grant: CodeGrant = {
      ...user,
      exp: Date.now() + CODE_MS,
      family: random(),
      id: random(),
      clientKey: signIn.clientKey,
      redirectUri: signIn.redirectUri,
      challenge: signIn.challenge,
    };
    return returnToClient(signIn, { code: sealer.seal("code", grant) });
  };

  const issueTokens = ({ family, clientKey, userId, login }: Grant): Response => {
    const grant = { family, clientKey, userId, login };
    const now = Date.now();
    return json(200, {
      access_token: sealer.seal("access", { ...grant, id: random(), exp: now + ACCESS_MS }),
      token_type: "Bearer",
      expires_in: seconds(ACCESS_MS),
      refresh_token: sealer.seal("refresh", { ...grant, id: random(), exp: now + REFRESH_MS }),
    });
  };

  const exchangeCode = (params: URLSearchParams, clientKey: string): Response => {
    const grant = open<CodeGrant>("code", params.get("code"));
    const redirectUri = params.get("redirect_uri");
    if (
      !grant ||
      grant.clientKey !== clientKey ||
      (redirectUri !== null && redirectUri !== grant.redirectUri) ||
      !same(sha256(params.get("code_verifier") ?? ""), grant.challenge) ||
      !isLive(grant)
    ) {
      return oauthFailure("invalid_grant", "The code is not valid for this request.");
    }
    if (usedCodes.addedAt(grant.id) !== undefined) {
      revoke(grant, "its authorization code was used twice");
      return oauthFailure("invalid_grant", "The code was already used.");
    }
    usedCodes.add(grant.id, grant.exp);
    return issueTokens(grant);
  };

  const refresh = (params: URLSearchParams, clientKey: string): Response => {
    const grant = open<Grant>("refresh", params.get("refresh_token"));
    if (!grant || grant.clientKey !== clientKey || !isLive(grant)) {
      return oauthFailure("invalid_grant", "Sign in again.");
    }
    const usedAt = usedRefreshTokens.addedAt(grant.id);
    if (usedAt !== undefined && Date.now() - usedAt > REFRESH_RETRY_MS) {
      revoke(grant, "an old refresh token was used again");
      return oauthFailure("invalid_grant", "Sign in again.");
    }
    usedRefreshTokens.add(grant.id, grant.exp);
    return issueTokens(grant);
  };

  const token = async (request: Request): Promise<Response> => {
    const body = await readBody(request);
    if (body === undefined) return oauthFailure("invalid_request", "Too large.", 413);
    const params = new URLSearchParams(body);

    const clientId = params.get("client_id") ?? "";
    if (!sealer.open<SealedClient>("client", clientId)) {
      return oauthFailure("invalid_client", "Unknown client. Register again.", 401);
    }
    if (!isThisResource(params)) {
      return oauthFailure("invalid_target", `Tokens are only issued for ${resource.href}.`);
    }
    switch (params.get("grant_type")) {
      case "authorization_code":
        return exchangeCode(params, sha256(clientId));
      case "refresh_token":
        return refresh(params, sha256(clientId));
      default:
        return oauthFailure("unsupported_grant_type", "Use authorization_code or refresh_token.");
    }
  };

  const routes: Record<string, (request: Request) => Response | Promise<Response>> = {
    "POST /register": register,
    "GET /authorize": showConsent,
    "POST /authorize": continueToGitHub,
    [`GET ${GITHUB_CALLBACK_PATH}`]: finishSignIn,
    "POST /token": token,
  };

  const authenticate = requireBearerAuth({
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    verifier: {
      verifyAccessToken: async (accessToken) => {
        const grant = open<Grant>("access", accessToken);
        if (!grant || !isLive(grant)) {
          throw new OAuthError("invalid_token", "The access token is invalid or has expired.");
        }
        return {
          token: accessToken,
          clientId: grant.clientKey,
          scopes: [],
          expiresAt: seconds(grant.exp),
          resource,
          extra: { userId: grant.userId, login: grant.login },
        };
      },
    },
  });

  return {
    route: async (request) =>
      oauthMetadataResponse(request, metadata) ??
      (await routes[`${request.method} ${new URL(request.url).pathname}`]?.(request)),
    authenticate,
  };
}
