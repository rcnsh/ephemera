import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOKEN_LIFETIMES } from "../src/oauth.ts";
import { ADMIN, PAGES, TOKEN, api, call } from "./helpers.ts";

afterEach(async () => {
	vi.useRealTimers();
	await reset();
});

const RESOURCE = `${PAGES}/mcp`;
const METADATA = `${PAGES}/.well-known/oauth-protected-resource/mcp`;
const REDIRECT = "http://127.0.0.1:33418/callback";
const ACCESS = { accessAud: "test-aud" };

let nextId = 1;

/** A JSON-RPC call to /mcp with this Authorization header (or none). */
function rpc(authorization: string | null, method = "tools/list"): Promise<Response> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2025-06-18",
	};
	if (authorization) headers.authorization = authorization;
	return call(RESOURCE, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: {} }) });
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	return { verifier, challenge };
}

/** Registers a public client the way T3 Code does (RFC 7591). */
async function register(): Promise<string> {
	const response = await call(`${PAGES}/oauth/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Test Client",
			redirect_uris: [REDIRECT],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(response.status).toBe(201);
	return ((await response.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, challenge: string, state = "xyz"): string {
	const url = new URL(`${ADMIN}/oauth/authorize`);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		scope: "mcp",
		resource: RESOURCE,
	}).toString();
	return url.toString();
}

/** Opens the consent page as the signed-in owner; the form's handle and the cookie that binds it. */
async function openConsent(clientId: string, challenge: string): Promise<{ handle: string; cookie: string; html: string }> {
	const response = await call(authorizeUrl(clientId, challenge), {}, ACCESS);
	expect(response.status).toBe(200);
	const html = await response.text();
	const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
	const cookie = response.headers
		.getSetCookie()
		.map((line) => line.split(";")[0])
		.join("; ");
	return { handle, cookie, html };
}

function decide(handle: string, cookie: string, decision: "approve" | "deny", origin = ADMIN): Promise<Response> {
	return call(
		`${ADMIN}/oauth/authorize`,
		{
			method: "POST",
			headers: { origin, cookie, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ handle, decision }).toString(),
		},
		ACCESS,
	);
}

function tokenRequest(params: Record<string, string>): Promise<Response> {
	return call(`${PAGES}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(params).toString(),
	});
}

interface Tokens {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	token_type: string;
	scope?: string;
}

/** Registration, consent and code exchange: what an OAuth MCP client does on first connect. */
async function signIn(): Promise<{ clientId: string; tokens: Tokens }> {
	const clientId = await register();
	const { verifier, challenge } = await pkce();
	const { handle, cookie } = await openConsent(clientId, challenge);
	const approved = await decide(handle, cookie, "approve");
	expect(approved.status).toBe(302);
	const location = new URL(approved.headers.get("location")!);
	expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
	expect(location.searchParams.get("state")).toBe("xyz");
	expect(location.searchParams.get("iss")).toBe(PAGES);
	const response = await tokenRequest({
		grant_type: "authorization_code",
		code: location.searchParams.get("code")!,
		redirect_uri: REDIRECT,
		client_id: clientId,
		code_verifier: verifier,
		resource: RESOURCE,
	});
	expect(response.status).toBe(200);
	return { clientId, tokens: await response.json() };
}

describe("OAuth discovery", () => {
	it("answers /mcp without a token with a 401 pointing at the resource metadata", async () => {
		const response = await rpc(null);
		expect(response.status).toBe(401);
		const challenge = response.headers.get("www-authenticate")!;
		expect(challenge).toMatch(/^Bearer /);
		expect(challenge).toContain(`resource_metadata="${METADATA}"`);
		expect(challenge).toContain('scope="mcp"');
	});

	it("publishes protected resource metadata naming this server as its issuer", async () => {
		const response = await call(METADATA);
		expect(response.status).toBe(200);
		const metadata = (await response.json()) as Record<string, unknown>;
		expect(metadata.resource).toBe(RESOURCE);
		expect(metadata.authorization_servers).toEqual([PAGES]);
		expect(metadata.scopes_supported).toEqual(["mcp"]);
	});

	it("publishes authorization server metadata with consent on the admin host", async () => {
		const response = await call(`${PAGES}/.well-known/oauth-authorization-server`);
		expect(response.status).toBe(200);
		const metadata = (await response.json()) as Record<string, unknown>;
		expect(metadata.issuer).toBe(PAGES);
		expect(metadata.authorization_endpoint).toBe(`${ADMIN}/oauth/authorize`);
		expect(metadata.token_endpoint).toBe(`${PAGES}/oauth/token`);
		expect(metadata.registration_endpoint).toBe(`${PAGES}/oauth/register`);
		expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
		expect(metadata.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
	});

	it("serves nothing for OAuth on the admin host but the authorize page", async () => {
		expect((await call(`${ADMIN}/oauth/token`, { method: "POST" }, ACCESS)).status).toBe(404);
	});
});

describe("OAuth sign-in", () => {
	it("registers, authorizes with PKCE, exchanges the code and lists the tools", async () => {
		const { tokens } = await signIn();
		expect(tokens.token_type.toLowerCase()).toBe("bearer");
		expect(tokens.expires_in).toBe(TOKEN_LIFETIMES.access);
		expect(tokens.refresh_token).toBeTruthy();
		const response = await rpc(`Bearer ${tokens.access_token}`);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("publish_page");
	});

	it("can publish with an OAuth token, and the page is served as usual", async () => {
		const { tokens } = await signIn();
		const response = await call(RESOURCE, {
			method: "POST",
			headers: {
				authorization: `Bearer ${tokens.access_token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-06-18",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_page", arguments: { html: "<p>via oauth</p>" } } }),
		});
		const text = await response.text();
		const result = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5)).result;
		const url = JSON.parse(result.content[0].text).url as string;
		expect(await (await call(url)).text()).toBe("<p>via oauth</p>");
	});

	it("shows who the client is and where access goes", async () => {
		const clientId = await register();
		const { html } = await openConsent(clientId, (await pkce()).challenge);
		expect(html).toContain("Allow Test Client to use ephemera?");
		expect(html).toContain("127.0.0.1");
		expect(html).toContain("an app on this computer");
		expect(html).toContain("owner@example.com");
	});

	it("refuses a code exchanged without the right PKCE verifier", async () => {
		const clientId = await register();
		const { challenge } = await pkce();
		const { handle, cookie } = await openConsent(clientId, challenge);
		const code = new URL((await decide(handle, cookie, "approve")).headers.get("location")!).searchParams.get("code")!;
		const response = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: (await pkce()).verifier });
		expect(response.status).toBe(400);
		expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
	});

	it("sends a denial back to the client as access_denied", async () => {
		const clientId = await register();
		const { handle, cookie } = await openConsent(clientId, (await pkce()).challenge);
		const response = await decide(handle, cookie, "deny");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("location")!);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("code")).toBeNull();
	});
});

describe("OAuth tokens", () => {
	it("refreshes, and the new access token works", async () => {
		const { clientId, tokens } = await signIn();
		const response = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
		expect(response.status).toBe(200);
		const refreshed = (await response.json()) as Tokens;
		expect(refreshed.access_token).not.toBe(tokens.access_token);
		expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
		expect((await rpc(`Bearer ${refreshed.access_token}`)).status).toBe(200);
	});

	it("refuses a wrong token with invalid_token", async () => {
		await signIn();
		const response = await rpc("Bearer not-a-real-token");
		expect(response.status).toBe(401);
		const challenge = response.headers.get("www-authenticate")!;
		expect(challenge).toContain('error="invalid_token"');
		expect(challenge).toContain(`resource_metadata="${METADATA}"`);
	});

	it("refuses an access token once it has expired", async () => {
		const { tokens } = await signIn();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + (TOKEN_LIFETIMES.access + 60) * 1000);
		const response = await rpc(`Bearer ${tokens.access_token}`);
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
	});

	it("doesn't take OAuth tokens on the HTTP API", async () => {
		const { tokens } = await signIn();
		expect((await api("/pages", { headers: { authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);
	});
});

describe("the bearer token", () => {
	it("still works on /mcp and the API, beside OAuth", async () => {
		const response = await rpc(`Bearer ${TOKEN}`);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("publish_page");
		expect((await api("/pages")).status).toBe(200);
	});
});

describe("approving a grant", () => {
	it("is refused without Cloudflare Access", async () => {
		const clientId = await register();
		const { challenge } = await pkce();
		expect((await call(authorizeUrl(clientId, challenge))).status).toBe(403);
		expect((await call(authorizeUrl(clientId, challenge), {}, { accessAud: "another-app" })).status).toBe(403);
		const { handle, cookie } = await openConsent(clientId, challenge);
		const unsigned = await call(`${ADMIN}/oauth/authorize`, {
			method: "POST",
			headers: { origin: ADMIN, cookie, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ handle, decision: "approve" }).toString(),
		});
		expect(unsigned.status).toBe(403);
		expect(unsigned.headers.get("location")).toBeNull();
	});

	it("isn't possible on the pages host", async () => {
		const clientId = await register();
		const url = authorizeUrl(clientId, (await pkce()).challenge).replace(ADMIN, PAGES);
		const response = await call(url);
		expect(response.status).toBe(404);
	});

	it("refuses a form posted from another origin, or without the browser's cookie", async () => {
		const clientId = await register();
		const { handle, cookie } = await openConsent(clientId, (await pkce()).challenge);
		expect((await decide(handle, cookie, "approve", "https://evil.example")).status).toBe(403);
		const noCookie = await decide(handle, "", "approve");
		expect(noCookie.status).toBe(400);
		expect(noCookie.headers.get("location")).toBeNull();
	});
});
