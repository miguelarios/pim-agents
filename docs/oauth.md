# GitHub sign-in over HTTP

By default the HTTP transport does no authentication. Set the variables below and a server
requires sign-in: an MCP client such as a claude.ai custom connector sends you to GitHub, and only
the GitHub accounts you list get in.

It is the same for all three servers and only applies to `PIM_MCP_TRANSPORT=http`. Over stdio the
variables are ignored, because the client starts the server itself.

**This is not a multi-user service.** Nobody can sign up, and everyone you allow uses the one
mailbox, calendar or address book the server is configured with.

## Set it up

1. **Give the server a public `https://` address** through your reverse proxy, at the root of its
   own hostname, such as `https://email-mcp.example.com`.
2. **Register a [GitHub OAuth app](https://github.com/settings/applications/new)** with the
   callback `https://email-mcp.example.com/auth/github/callback`. One app can serve all three
   servers: add a callback URL for each. Leave Device Flow off, and turn wildcard matching off.
3. **Set the variables** and start the server. It logs `GitHub sign-in required, public address …`.
4. **Add `https://email-mcp.example.com/mcp`** as a connector in the client and sign in.

| Variable | Meaning |
|----------|---------|
| `PIM_MCP_PUBLIC_URL` | The server's public address, with no path |
| `PIM_MCP_OAUTH_SECRET` | At least 32 random characters: `openssl rand -base64 48`. Seals everything the server hands out |
| `PIM_MCP_GITHUB_CLIENT_ID` | From the OAuth app |
| `PIM_MCP_GITHUB_CLIENT_SECRET` | From the OAuth app |
| `PIM_MCP_GITHUB_ALLOWED_USERS` | Comma-separated GitHub usernames. `id:<number>` allows an account by its id, which survives a rename and cannot be taken over by someone who registers a freed username (`https://api.github.com/users/<name>` shows it) |
| `PIM_MCP_OAUTH_REDIRECT_URIS` | Optional. Callbacks of other hosted clients, comma-separated |

Setting any of them, even blank, turns sign-in on. An incomplete set stops the server at startup
with the names of what is missing, so a typo cannot leave it open.

## Who can connect

- **Clients:** Claude (`https://claude.ai/api/mcp/auth_callback` and the `claude.com` one) and apps
  on your own computer, which return to a loopback address on any port. Other hosted clients need
  `PIM_MCP_OAUTH_REDIRECT_URIS`. A client registers itself; registering gives it nothing until you
  sign in.
- **People:** the accounts in `PIM_MCP_GITHUB_ALLOWED_USERS`, checked at sign-in, at every token
  refresh and on every request.

GitHub is asked for no scopes, so it only confirms who you are. Its token is used once for that and
not kept.

## Behind a reverse proxy

Route the whole hostname to the server and do not put the proxy's own login in front: it would
break the flow. Rate-limit the sign-in routes, which anyone can call.

If you restrict by source address, the paths differ in who calls them:

| Path | Called by |
|------|-----------|
| `/mcp`, `/token`, `/register`, `/.well-known/oauth-*` | The client. For claude.ai on any device that is Anthropic's servers ([their addresses](https://platform.claude.com/docs/en/api/ip-addresses)) |
| `/authorize`, `/auth/github/callback` | **Your own browser**, from wherever you are. Restricting these to the client's addresses breaks sign-in |

An app on your own computer calls all of them from your address, so an Anthropic-only rule shuts it
out. Run a second copy on loopback for those.

## Signing out

- **One person:** remove them from the list and restart.
- **Everyone:** change `PIM_MCP_OAUTH_SECRET` and restart.

Access tokens last an hour and refresh tokens 30 days from their last use. A refresh token is
replaced each time it is used, and using an old one again signs that connection out.

Nothing is stored on disk, so there is no volume to mount. Which codes and refresh tokens were
already used is kept in memory, so a restart forgets that, and the server must run as a single
instance.

## Troubleshooting

| Symptom | Cause |
|---------|-------|
| `GitHub sign-in is partly configured` at startup | The message names the missing variables |
| GitHub says the `redirect_uri` is not associated with the application | The OAuth app lacks `<public URL>/auth/github/callback`, exactly |
| "This account has no access" | The browser is signed in to GitHub as an account that is not on the list |
| "This sign-in has expired" | More than 10 minutes passed, or the page was opened in another browser |
| "This app is not registered" | The secret or the public URL changed. Remove the connector in the client and add it again |
