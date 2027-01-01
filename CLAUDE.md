# CLAUDE.md

## Project Overview

PIM Agents — AI agent tooling for email (IMAP/SMTP), calendar (CalDAV), and contacts (CardDAV).

Monorepo with 4 packages:
- `packages/core` — `@miguelarios/pim-core` — shared config, validation, errors, vCard utilities
- `packages/card-mcp` — `@miguelarios/card-mcp` — CardDAV contacts MCP server
- `packages/email-mcp` — `@miguelarios/email-mcp` — IMAP/SMTP email MCP server
- `packages/cal-mcp` — `@miguelarios/cal-mcp` — CalDAV calendar MCP server

## Development Commands

- `npm run build` — Build all packages via Turborepo
- `npm test` — Run all tests via Vitest
- `npm run lint` — Lint via Biome
- `npm run format` — Auto-format via Biome
- `npm run typecheck` — Type-check all packages

### Package-specific
- `cd packages/core && npx vitest run` — Run core tests
- `cd packages/card-mcp && npx vitest run` — Run card-mcp tests
- `cd packages/email-mcp && npx vitest run` — Run email-mcp tests

## Architecture

- MCP-first: each server uses `@modelcontextprotocol/server` v2 (`McpServer`, served by `serve` from `@miguelarios/pim-core/mcp`) and speaks protocol revision `2026-07-28`, while still serving 2025-era clients from the same tool definitions
- Transport is chosen at startup by `PIM_MCP_TRANSPORT`: stdio (default) or Streamable HTTP. `createServer` in each `main.ts` is a factory that the HTTP transport calls once per request (2026-07-28) or once per session (2025-era), so it only builds an `McpServer` around services created once in `startServer`. It must not open connections or install process handlers
- HTTP has optional GitHub sign-in (`packages/core/src/mcp/oauth.ts`, `docs/oauth.md`), turned on by environment variables and applied by `serve`. Tool code never sees it. It keeps no state on disk: everything handed out is sealed with `PIM_MCP_OAUTH_SECRET`
- Tools are declared as `ToolDef[]` arrays and registered via `registerTools` from `@miguelarios/pim-core/mcp` — that subpath is the shared MCP facade (schemas, result helpers, error mapping, confirmation gate)
- Input schemas are hand-written JSON Schema wrapped with `fromJsonSchema`; output schemas are valibot, converted with `@valibot/to-json-schema`
- Irreversible operations gate on `confirmDestructive` (yes/no) or `chooseDestructive` (pick one of several ways to proceed, plus Cancel), which use the spec's multi round-trip request pattern (`PIM_MCP_CONFIRM=off` bypasses them; `chooseDestructive` then takes its default)
- CLI access via MCPorter (no separate CLI wrappers needed)
- Per-server credentials via env vars
- Shared core library for config, errors, vCard parsing

## Code Style

- TypeScript strict mode, ES modules
- Double quotes, 2-space indent, semicolons (Biome enforced)
- PascalCase classes, camelCase functions/variables
- Valibot for validation (not Zod)
- Test with Vitest, globals enabled

## Testing

- TDD: write failing test first, then implement
- Unit tests next to source: `src/__tests__/*.test.ts`
- Mock external dependencies (tsdav, imapflow, nodemailer, MCP SDK)
- `vi.mock("tsdav")` for CardDAV tests
- `vi.mock("imapflow")` and `vi.mock("mailparser")` for email IMAP tests
- `vi.mock("nodemailer")` with `vi.hoisted()` for SMTP tests
- Tool handlers are invoked directly via `dispatchTool` from `@miguelarios/pim-core/mcp`
- Each server has a `src/__tests__/roundtrip.test.ts` that drives a real `@modelcontextprotocol/client` over `InMemoryTransport` on both protocol eras — that's what proves wire conformance (schemas advertised, arguments validated, confirmation round trips). It also serves the shipped `createServer` over real Streamable HTTP; `packages/core/src/__tests__/http.test.ts` covers the HTTP transport itself

## Pull Requests

`.github/pull_request_template.md` is the default body — fill its sections and delete the
"Bug fixes only" block when it does not apply. Type-specific emphasis:

- **feat** — what it lets a user do that they could not before, and the design decisions a
  reviewer would otherwise reverse-engineer from the diff (what was rejected, and why).
- **fix** — keep the bug block. Current behaviour, expected behaviour, reproduction. Say what
  the root cause turned out to be, not just the symptom.
- **refactor / chore** — what is equivalent before and after, and what proves it (usually:
  the existing tests, unchanged).
- **docs** — what was wrong or missing. Skip Testing when nothing runs, but keep Release:
  merging a version bump publishes it, so "no release" is a claim worth stating rather than
  an absence a reviewer has to interpret.

Merges are **squash merges**, so:

- The PR **title** becomes the commit subject on `main`, with `(#N)` appended. Use the
  Conventional-Commit form the history already uses: `feat(cal-mcp): …`, `fix(core): …`.
  Title the PR for the *whole* change, not for whichever commit happens to be first.
- The squash **body is built from the branch's commit messages**, not from the PR body. So
  commit messages are permanent and worth writing properly; the PR body is for reviewers.

One PR is one concern, because that title has to describe a single change — so repo-wide
convention changes do not ride along with a feature.

## What not to commit

- **Implementation plans** (step-by-step checklists, progress tracking, `- [ ]` task lists)
  stay out of the repo. Their value expires the moment they are executed, and they
  accumulate. `docs/superpowers/plans/` is legacy — do not add to it.
- **Design docs** (`docs/superpowers/specs/`) are worth keeping: the decisions, trade-offs
  and rejected alternatives stay useful long after the work lands. Commit one **with the
  implementation, in the same PR** — never as a separate earlier commit, which mislabels the
  branch and makes a feature look like a docs change.
- Planning output that is neither of those — scratch notes, exploratory scripts — belongs in
  the session scratchpad, not the repo.

## Publishing

- All 4 packages publish independently to npm under `@miguelarios` scope
- **Merging the release PR is the release.** Bump the version in
  `packages/<pkg>/package.json`, add the matching `## <version> (<date>)` section to that
  package's `CHANGELOG.md`, and merge to `main`. `release.yml` detects the changed version,
  publishes to npm, then pushes the `<package>/v<version>` tag and creates the GitHub Release
  with the changelog section as its notes. No local git client is needed, so a release can be
  finished entirely from the GitHub web UI or a cloud session.
- Publish order is handled automatically: `pim-core` is sorted ahead of the MCP servers
- npm authentication is **Trusted Publishing** (OIDC): each package's trusted publisher on npmjs.com names `release.yml`, and there is no npm token to expire. If a publish fails after the release PR merged, re-run it with **Actions → Release on merge → Run workflow** (`gh workflow run release.yml`): a manual run releases every package version that has no tag yet.
- Pushing a `<package>/v<version>` tag by hand runs `publish.yml`'s tag trigger, but npm only authorises it if the package's trusted publishers also include `publish.yml`.
  Note this path publishes to npm only — the GitHub Release and changelog notes are written by
  `release.yml`, so a hand-pushed tag leaves no Release behind
- If one package in a batch fails to publish, the others are still tagged and released; the failed
  one is skipped with a warning and the run goes red. Re-running the job resumes it, since each
  step checks npm and the existing tag/release before acting
- Publishing is idempotent: a version already on npm is skipped, so a failed run can be re-run
- Each released server (not `pim-core`) also gets a container image,
  `ghcr.io/miguelarios/<server>:<version>`, built by `docker.yml` from the published npm package
  after the tag job. If only the image fails, `gh workflow run release.yml` will not retry it (the
  version is already tagged): re-run the failed job, or run **Actions → Container image → Run
  workflow** with the package and version
- The version in the tag must match `package.json`, or the publish fails rather than shipping a mismatch
- `.npmignore` excludes test files from published packages

## Filing issues

Issue templates are inherited from `miguelarios/.github` and are **not** in this
checkout — GitHub does not include default community health files in clones.
Resolve them through the API; never freehand the body.

Routing table: https://github.com/miguelarios/.github/blob/main/CONTRIBUTING.md

| Template | Use for | Label |
| --- | --- | --- |
| `-T Bug` | Wrong behavior. Needs expected vs actual, repro steps, logs, version, OS. | `bug` |
| `-T Feature` | New capability. Needs a problem statement naming who is blocked, plus alternatives. | `enhancement` |
| `-T Chore` | Chore, refactor, bump, deploy. Needs acceptance criteria and rollback. | `chore` |
| `-T Docs` | Docs wrong or missing. Needs exact path, expected vs actual. | `documentation` |

```bash
gh issue create -T Bug --title "fix: <symptom> when <trigger>" --label bug
```

Do **not** file an issue for a question or an undecided observation. Raise it in
the working thread instead.

**PR bodies are not inherited here.** This repo has its own
`.github/pull_request_template.md` on disk, which overrides the account default.
Read it directly — see `## Pull Requests` above for the per-type emphasis.

Issue conventions that match what `## Pull Requests` already requires:

- Titles use Conventional Commit prefixes: `feat`, `fix`, `refactor`, `chore`,
  `docs`, `build`. Describe the user-visible effect, not the implementation.
- Close issues with a visible `Closes #<issue>` line in the PR's Related section.
- Redact tokens, API keys, and internal hostnames before pasting logs.
