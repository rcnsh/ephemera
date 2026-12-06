import { AuthorizationError, CimdFetchError, insufficientScope, OAuthAuthorizationServer, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";

/*
 * OAuth 2.1 for the MCP endpoint, for clients that can't send a static header
 * (T3 Code's "Add MCP server" dialog). The bearer token keeps working beside
 * it: handleAgent in index.ts checks EPHEMERA_TOKEN first and only hands a
 * request without it to the resource server here.
 *
 * Where things live:
 * - Issuer, metadata, registration (RFC 7591) and token endpoints: PAGES_HOST,
 *   next to /mcp, so MCP clients reach them without signing in to anything.
 * - The authorize endpoint (sign-in and consent): ADMIN_HOST/oauth/authorize,
 *   behind the same Cloudflare Access app as the dashboard. Nothing on
 *   PAGES_HOST can approve a grant.
 * - Grants, tokens and registered clients: KV (OAUTH_KV), stored by the
 *   library as hashes, with props encrypted by the token.
 */

/** The one scope: everything the MCP server does, as the bearer token allows. */
export const MCP_SCOPE = "mcp";

/** What a grant carries to the MCP handler. */
interface OAuthProps {
	/** The Access identity that approved the grant. */
	user: string;
}

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

export const TOKEN_LIFETIMES = {
	access: HOUR,
	/** A grant lasts while its client keeps refreshing, and ends after this long idle. */
	refreshIdle: 30 * DAY,
} as const;

/** How the MCP request goes on once its token is accepted; keyed by request, see `mcpWithOAuth`. */
const continuations = new WeakMap<Request, (request: Request) => Promise<Response>>();

interface Roles {
	server: OAuthAuthorizationServer<Env>;
	resource: OAuthResourceServer<Env, OAuthProps>;
}

let built: { key: string; roles: Roles } | undefined;

/** The authorization and resource servers for this deployment's hosts, built once per isolate. */
function roles(env: Env): Roles {
	const key = `${env.PAGES_HOST} ${env.ADMIN_HOST}`;
	if (built?.key === key) return built.roles;
	const issuer = `https://${env.PAGES_HOST}`;
	const resource = `${issuer}/mcp`;
	const server = new OAuthAuthorizationServer<Env>({
		issuer,
		resources: [resource],
		authorizeEndpoint: `https://${env.ADMIN_HOST}/oauth/authorize`,
		tokenEndpoint: `${issuer}/oauth/token`,
		clientRegistrationEndpoint: `${issuer}/oauth/register`,
		scopesSupported: [MCP_SCOPE, "offline_access"],
		accessTokenTTL: TOKEN_LIFETIMES.access,
		refreshTokenTTL: TOKEN_LIFETIMES.refreshIdle,
		refreshTokenIdleTTL: TOKEN_LIFETIMES.refreshIdle,
		onError: ({ status, code, description }) => console.warn(`oauth: ${status} ${code}: ${description}`),
	});
	const resourceServer = new OAuthResourceServer<Env, OAuthProps>({
		resourceMetadata: { resource, authorization_servers: [issuer], resource_name: "ephemera" },
		requiredScopes: [MCP_SCOPE],
		validateToken: (env) => (resource, token) => server.validateToken(resource, token, env),
		handler: {
			fetch(request, _env, ctx) {
				if (!ctx.auth.scope.includes(MCP_SCOPE)) return insufficientScope(ctx.auth, [MCP_SCOPE]);
				const next = continuations.get(request);
				if (!next) throw new Error("MCP request reached the OAuth handler without a continuation");
				return next(request);
			},
		},
	});
	built = { key, roles: { server, resource: resourceServer } };
	return built.roles;
}

/** True for the paths on PAGES_HOST that `oauthRoute` answers. */
export function isOAuthPath(pathname: string): boolean {
	return pathname.startsWith("/.well-known/oauth-") || pathname === "/oauth/token" || pathname === "/oauth/register";
}

/** Discovery documents, client registration and the token endpoint, on PAGES_HOST. */
export async function oauthRoute(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const { pathname } = new URL(request.url);
	const { server, resource } = roles(env);
	if (pathname.startsWith("/.well-known/oauth-protected-resource")) return resource.fetch(request, env, ctx);
	if (pathname === "/oauth/register" && request.method === "POST") {
		// Registering grants nothing, but each one is a KV write; keep floods off the namespace.
		const address = request.headers.get("cf-connecting-ip") ?? "unknown";
		if (!(await env.CLIENT_REGISTRATIONS.limit({ key: address })).success) {
			return Response.json({ error: "temporarily_unavailable", error_description: "Too many registrations; try again in a minute" }, { status: 429, headers: { "retry-after": "60" } });
		}
	}
	return server.fetch(request, env, ctx);
}

/**
 * `/mcp` for a request without the bearer token: the resource server answers a
 * missing or bad OAuth token with a 401 pointing at its metadata, and passes a
 * good one on to `serve`.
 */
export function mcpWithOAuth(request: Request, env: Env, ctx: ExecutionContext, serve: (request: Request) => Promise<Response>): Promise<Response> {
	continuations.set(request, serve);
	return roles(env).resource.fetch(request, env, ctx);
}

function escape(text: string): string {
	return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const CSS = `
:root { color-scheme: light dark; --fg: #1a1a1a; --muted: #555; --bg: #fafafa; --card: #fff; --line: #ddd; --accent: #1f5fbf; --warn: #8a4b00; }
@media (prefers-color-scheme: dark) { :root { --fg: #eee; --muted: #aaa; --bg: #151515; --card: #1f1f1f; --line: #333; --accent: #7aa7f0; --warn: #f0b060; } }
body { font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); margin: 0; padding: 32px 16px; }
main { max-width: 32rem; margin: 0 auto; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 24px; }
h1 { font-size: 1.3rem; margin: 0 0 12px; }
p { margin: 0 0 12px; }
.muted { color: var(--muted); font-size: .9rem; }
.warn { color: var(--warn); }
code { font-size: .9em; overflow-wrap: anywhere; }
.actions { display: flex; gap: 12px; margin-top: 20px; }
button { font: inherit; padding: 8px 18px; border-radius: 6px; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
button[value=approve] { background: var(--accent); border-color: var(--accent); color: #fff; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

/** A page on ADMIN_HOST. No form-action in its CSP: approving redirects the form post to the client's own address. */
function page(title: string, body: string, status: number, extra?: Headers): Response {
	const nonce = crypto.randomUUID().replaceAll("-", "");
	const headers = new Headers(extra);
	headers.set("content-type", "text/html; charset=utf-8");
	headers.set("cache-control", "no-store");
	headers.set("content-security-policy", `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`);
	headers.set("x-frame-options", "DENY");
	// same-origin, as on the dashboard: no-referrer would make the form post's Origin null.
	headers.set("referrer-policy", "same-origin");
	headers.set("x-content-type-options", "nosniff");
	const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style nonce="${nonce}">${CSS}</style>
<main>
${body}
</main>
</html>
`;
	return new Response(html, { status, headers });
}

function problem(message: string, status = 400): Response {
	return page("ephemera: can't connect", `<h1>Can't connect this app</h1>\n<p>${escape(message)}</p>\n<p class="muted">Start connecting again from the app.</p>`, status);
}

/**
 * ADMIN_HOST/oauth/authorize: asks the signed-in owner whether an MCP client
 * may use ephemera, and on yes completes the grant. The caller has already
 * checked the request came through Cloudflare Access; `user` is who signed in.
 */
export async function handleAuthorize(request: Request, env: Env, user: string): Promise<Response> {
	const oauth = roles(env).server.getOAuthApi(env);
	try {
		if (request.method === "GET") {
			const auth = await oauth.parseAuthRequest(request);
			const details = await oauth.describeConsent(auth);
			const consent = await oauth.beginConsent(auth);
			const name = escape(details.clientName);
			const origin = details.clientDomain ? `Published by <strong>${escape(details.clientDomain)}</strong>.` : "This app registered itself, so its name isn't verified.";
			const body = `<h1>Allow ${name} to use ephemera?</h1>
<p>It will be able to publish, change, list and delete pages and mockups, as an agent with the ephemera token can.</p>
<p>${origin} Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from it.</p>' : ""}
<p class="muted">Signed in as ${escape(user)}.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(consent.handle)}">
<div class="actions"><button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></div>
</form>`;
			return page(`Allow ${details.clientName}?`, body, 200, consent.headers);
		}
		if (request.method !== "POST") return problem("Method not allowed", 405);
		if (request.headers.get("origin") !== `https://${env.ADMIN_HOST}`) return problem("This form came from somewhere else.", 403);
		const form = await request.formData().catch(() => new FormData());
		const handle = String(form.get("handle") ?? "");
		if (form.get("decision") !== "approve") {
			const denied = await oauth.denyConsent(request, handle);
			denied.headers.set("location", denied.redirectTo);
			return new Response(null, { status: 302, headers: denied.headers });
		}
		const approved = await oauth.approveConsent(request, handle, { scope: [MCP_SCOPE] });
		const { redirectTo } = await oauth.completeAuthorization({
			request: approved.request,
			userId: user,
			metadata: {},
			scope: approved.request.scope,
			props: { user } satisfies OAuthProps,
		});
		approved.headers.set("location", redirectTo);
		return new Response(null, { status: 302, headers: approved.headers });
	} catch (error) {
		// Back to the client only once the library has checked its redirect URI.
		if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
		if (error instanceof AuthorizationError) return problem(error.description || "This sign-in request isn't valid.");
		if (error instanceof CimdFetchError) return problem("This app's details couldn't be fetched, so it can't be verified.");
		throw error;
	}
}
