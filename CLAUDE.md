# ephemera

Instant web pages for agents, on one Cloudflare Worker. The README explains what it does and how to self-host it. This file covers what you need before you change the code.

## Commands

- `pnpm test`: vitest in workerd (`@cloudflare/vitest-plugin`). Bindings for tests are in `vitest.config.ts`; keep them in step with `cloudflare.config.ts`.
- `pnpm typecheck`: needs no `.env`.
- Deploy with `cf`, not Wrangler: `pnpm deploy` (D1 migrations, then `cf deploy`). Ask Jacob before deploying. Afterwards check `https://PAGES_HOST/` answers 200 and `https://ADMIN_HOST/` redirects to Access. Tests mock Browser Rendering, so after a deploy that touches `src/thumbnails.ts`, the thumbnail routes or `@cloudflare/puppeteer`, look at the dashboard's thumbnails.
- `/mcp` answers JSON-RPC as `text/event-stream`: with curl, parse the `data:` line. Test new tools with curl, since a running agent session keeps its old tool list.
- `cf d1 migrations list <db-id>` shows pending migrations.

## Auth

The README's first table is the list of who can reach what. Keep it accurate when you add a route.

- `EPHEMERA_TOKEN` is the bearer token for `/api/*` and `/mcp`, and the HMAC key for upload tokens, view passes and dashboard CSRF tokens (`src/auth.ts`). Claude Code's header helper, curl and the tests use it, so don't change how it's checked.
- `ADMIN_HOST` sits behind a Cloudflare Access app. `handleDashboard` refuses any request whose `ctx.access.aud` isn't `ACCESS_AUD`. Anything that grants access (private-page passes at `/open/…`, OAuth consent at `/oauth/authorize`) goes on `ADMIN_HOST` after that check, never on `PAGES_HOST`.
- OAuth for MCP clients that can't send a header lives in `src/oauth.ts`, built on `@cloudflare/workers-oauth-provider` (split roles, both in this Worker):
  - The issuer is `https://PAGES_HOST`, and metadata, registration and token endpoints are there too, so clients reach them without Access. The authorize endpoint is on `ADMIN_HOST`, so only Access can approve a grant.
  - `handleAgent` (`src/index.ts`) checks the bearer token first. Only a `/mcp` request without it goes to the resource server, which answers with the 401 challenge or passes a valid OAuth token on to `handleMcp`. `/api` takes only the bearer token.
  - Grants live in KV (`OAUTH_KV`, created by hand, with its ID in `.env` as `OAUTH_KV_ID`). The library stores tokens hashed. Access tokens last 1 hour, and a grant ends after 30 days without a refresh (`TOKEN_LIFETIMES`).
  - There is one scope, `mcp`. The consent page always grants exactly that.
  - The consent page's CSP has no `form-action`. Approving redirects the form post to the client's redirect URI, and `form-action 'self'` would block that redirect.
  - Before you change the library's options, read its docs in `node_modules/@cloudflare/workers-oauth-provider/docs/`, not memory.
- Rate-limit namespace IDs `4831`–`4833` must stay unique in the Cloudflare account.

## Skills

`skills/` holds the agent skills that ship with the server (`npx skills add rcnsh/ephemera`). Change a skill in the same PR as the tools or limits it describes. `test/skills.test.ts` fails when a skill names a tool the server doesn't register or quotes a limit that isn't `LIMITS`. Tool mechanics belong in the tool descriptions (`src/mcp.ts`); a skill carries the craft around them.

## Logging

Passes and upload tokens are in URL paths, so invocation logs are off. The Worker writes its own redacted log line for each request (`src/logging.ts`). Never log a URL or an `Authorization` header without passing it through `redact`.

Cloudflare still attaches the request URL to each log event, with the pass's or token's signature replaced by `REDACTED`. Search stored logs with `cf o11y telemetry query --body @file.json` (`parameters.needle.value`, `view: events`, `timeframe` in ms).

## Dependencies

`@modelcontextprotocol/server` is pinned to the exact version `agents` requires. Bump the two together.

## Decisions

- Versions are whole copies in R2, not a content-addressed manifest: a manifest would change how live files are laid out, and nothing hits a limit.
