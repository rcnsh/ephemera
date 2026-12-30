import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { limitedBody } from "./api.ts";
import { bytesText, durationText, LIMITS, PageError } from "./domain.ts";
import { LIST_LIMITS, type Operations, READ_LIMIT } from "./operations.ts";

const fileList = z.array(
	z.object({
		path: z.string().describe('Path inside the page, e.g. "index.html", "css/app.css", "img/chart.png"'),
		content: z.string().describe("File contents: plain text, or base64 when encoding is \"base64\""),
		encoding: z.enum(["utf8", "base64"]).optional().describe('Use "base64" for binary files such as images; defaults to "utf8"'),
	}),
);

/** A page's content: exactly one of these. */
const content = {
	files: fileList
		.min(1)
		.optional()
		.describe(`The page's files. There must be an index.html at the root. At most ${LIMITS.pageFiles} files and ${bytesText(LIMITS.pageBytes)}.`),
	html: z.string().optional().describe("Instead of files: a single HTML document, served as index.html"),
	markdown: z.string().optional().describe("Instead of files: a Markdown document, rendered to a styled index.html"),
};

const ttl = z
	.union([z.string(), z.number()])
	.optional()
	.describe(`When the page expires: a duration like "30m", "2h", "7d" (${durationText(LIMITS.minTtl)} to ${durationText(LIMITS.maxTtl)}) or a number of seconds. Omit it, or give "permanent", to keep the page until it's deleted. Give one when the user asks for the page to expire, or when it's obviously scratch work nobody will come back to.`);

const label = z.string().optional().describe("A short human-readable name for the page, shown in the dashboard and list_pages");

const visibility = z
	.enum(["public", "private"])
	.optional()
	.describe('"public" (the default): anyone with the URL can open it. "private": the owner signs in to open it, or uses the password if it has one; share_link makes links for others.');

const password = z
	.string()
	.optional()
	.describe("Lets people open a private page with this password (8+ characters). Implies private. Only set one when the user asks, and tell them what it is.");

const agent = z.string().optional().describe('Which agent is publishing, e.g. "claude-code" or "codex"');

const publishGuide = (host: string) => `Publish a web page at https://${host}/<id>/ and get its URL back. It's kept until it's deleted, unless you give it a ttl, in which case it's deleted automatically when that runs out.

Write links between the page's own files as relative paths ("style.css", "img/a.png", "./data.json"), not root-relative ones ("/style.css"): every page lives under its own /<id>/ folder. Root-relative links in HTML attributes are fixed automatically, but ones inside CSS or JavaScript aren't; the response lists any it found as warnings.

Give the content as exactly one of: files, html (one HTML document) or markdown (rendered for you). For a folder already on disk, or large or binary files, use upload_url instead: it gives the URL straight away and takes a zip from curl, so the files don't pass through this call.

Pages are sandboxed: scripts, forms, popups, fetch and CDN imports work, but localStorage, sessionStorage, IndexedDB and cookies don't. External resources (CDNs, images, APIs) load normally.`;

const mockupGuide = (host: string) => `Publish a set of mockups to compare, kept permanently in the mockup gallery, and get its URL back: https://${host}/<project>-<name>-<10 characters>/. Use this instead of publish_page whenever the user asks for mockups or design options.

Put each option in its own top-level folder with its own index.html: a/index.html, b/index.html, or descriptive names like compact/ and roomy/. The folder name is the option's name. Without a root index.html, the set's URL shows every option side by side; add a root index.html only for a custom comparison page. A single root index.html with no option folders is one option, "main".

Every option starts pending. When the user picks or rejects options, record it with set_verdict. patch_page adds an option when it adds a folder, and removing a folder (remove: ["b/"]) removes that option and its verdict. Links between files should be relative, as for publish_page.`;

/** Compact JSON: indentation costs agents tokens and tells them nothing. */
function text(value: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/**
 * Tool hints, stated in full: a tool without them counts as destructive and
 * not idempotent, so cautious clients would ask before every call. Every tool
 * here acts on this server's own pages, never the open world.
 */
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
function writes(hints: { destructive: boolean; idempotent: boolean }) {
	return { readOnlyHint: false, destructiveHint: hints.destructive, idempotentHint: hints.idempotent, openWorldHint: false };
}

const instructions = `ephemera hosts web pages for agents. publish_page (or upload_url for a folder on disk) returns a URL to give the user; publish_mockup is for design options, with set_verdict to record which the user picks.

To change a page later, even one another session made: list_pages finds it by label or id, get_page shows its files, read_file reads one, then patch_page changes a few files or update_page replaces them all. Every change keeps the old files as a version: list_versions and diff_versions show what changed, rollback_page undoes it.

Times are ISO 8601 in UTC. A null expiresAt means the page is permanent.`;

/** Runs a tool body, turning page errors into tool errors the agent can read. */
async function run(body: () => Promise<unknown>) {
	try {
		return text(await body());
	} catch (error) {
		if (error instanceof PageError) return { content: [{ type: "text" as const, text: error.message }], isError: true };
		throw error;
	}
}

/** The tools, with descriptions naming the pages host they publish to. */
function server(ops: Operations, host: string): McpServer {
	const mcp = new McpServer({ name: "ephemera", version: "1.0.0" }, { instructions });
	const id = z.string().describe(`The page id: the part of its URL after the host, https://${host}/<id>/`);

	mcp.registerTool(
		"publish_page",
		{
			description: publishGuide(host),
			inputSchema: z.object({
				...content,
				ttl,
				label,
				agent,
				slug: z
					.string()
					.optional()
					.describe(`A few words for the URL, e.g. "q3 report" gives https://${host}/q3-report-k3x7q2/. Lowercased and hyphenated for you; a random suffix is always added. Omit for a random id.`),
				visibility,
				password,
			}),
			annotations: writes({ destructive: false, idempotent: false }),
		},
		({ files, html, markdown, ...rest }) => run(() => ops.publish({ ...rest, content: { files, html, markdown } })),
	);

	mcp.registerTool(
		"publish_mockup",
		{
			description: mockupGuide(host),
			inputSchema: z.object({
				project: z.string().describe('The project the mockups are for, e.g. "my-app" or "website"; sets are grouped by it'),
				name: z.string().describe('What the mockups are of, e.g. "widget density" or "settings page"'),
				files: fileList
					.min(1)
					.describe(`The set's files: one top-level folder per option, each with its own index.html (a/index.html, compact/index.html, ...). At most ${LIMITS.pageFiles} files and ${bytesText(LIMITS.mockupBytes)}.`),
				agent,
				visibility,
				password,
			}),
			annotations: writes({ destructive: false, idempotent: false }),
		},
		({ files, ...rest }) => run(() => ops.publishMockup({ ...rest, content: { files } })),
	);

	mcp.registerTool(
		"set_verdict",
		{
			description: "Record the user's verdict on one option of a mockup set: picked, rejected, or pending again. Only do this for verdicts the user actually gave.",
			inputSchema: z.object({
				id,
				option: z.string().describe("The option's name: its top-level folder, or \"main\" for a set that is a single page"),
				verdict: z.enum(["pending", "picked", "rejected"]),
				note: z.string().optional().describe("One line on why, e.g. \"denser but the labels are too small\". Omit to keep the current note; an empty string clears it."),
			}),
			annotations: writes({ destructive: false, idempotent: true }),
		},
		(input) => run(() => ops.setVerdict(input.id, input.option, input.verdict, input.note)),
	);

	mcp.registerTool(
		"update_page",
		{
			description: `Replace all the files of a live page. The URL and expiry stay the same, so an open tab just needs a refresh. The previous files are kept as a version (the last ${LIMITS.keptVersions}) that rollback_page can bring back.`,
			inputSchema: z.object({ id, ...content }),
			// The replaced files stay as a version that rollback_page brings back.
			annotations: writes({ destructive: false, idempotent: false }),
		},
		({ id, ...content }) => run(() => ops.update(id, content)),
	);

	mcp.registerTool(
		"patch_page",
		{
			description:
				"Change some files of a live page and keep the rest: files are added or replaced, remove deletes paths. Cheaper than update_page when only a few files change. Adds a version like update_page does. On a page of tens of MB, re-upload the whole folder with upload_url instead: a patch copies every unchanged file and can time out.",
			inputSchema: z.object({
				id,
				files: fileList.optional().describe("Files to add or replace"),
				remove: z.array(z.string()).optional().describe('Paths to delete, e.g. ["old.css"]; a path ending in "/" deletes that folder, e.g. ["b/"]'),
			}),
			annotations: writes({ destructive: false, idempotent: false }),
		},
		({ id, ...changes }) => run(() => ops.patch(id, changes)),
	);

	mcp.registerTool(
		"upload_url",
		{
			description: `Get a URL that takes a zip of a page's files from curl, for folders on disk and files too big or binary to send inline. Without id, publishes a placeholder page and returns its final URL too; the placeholder expires with the upload URL, and its first new files (from the upload, update_page or patch_page) give the page its ttl (permanent if none), unless extend_page changed its expiry first. With id, the upload replaces that page's files and leaves its expiry alone. The URL works for one upload, within an hour (an upload that fails can be retried with it); ask again for the next one. Each upload adds a version. Run the returned command with <folder> replaced; index.html must be at the folder's root.`,
			inputSchema: z.object({
				id: id.optional().describe("An existing page to upload new files for; omit to start a new page"),
				ttl,
				label,
				agent,
				visibility,
				password,
			}),
			annotations: writes({ destructive: false, idempotent: false }),
		},
		(input) => run(() => ops.uploadUrl(input)),
	);

	mcp.registerTool(
		"extend_page",
		{
			description:
				`Change when a page expires. On a page with a ttl, a duration adds to its current expiry (at most ${durationText(LIMITS.maxTtl)} from now) and "permanent" stops it expiring. On a permanent page (the default), a duration makes it expire that long from now.`,
			inputSchema: z.object({ id, ttl: z.union([z.string(), z.number()]).describe('A duration like "2h" or "7d", or "permanent"') }),
			annotations: writes({ destructive: false, idempotent: false }),
		},
		(input) => run(() => ops.extend(input.id, input.ttl)),
	);

	mcp.registerTool(
		"delete_page",
		{
			description: "Delete a page now. Its URL immediately starts answering 410 Gone.",
			inputSchema: z.object({ id }),
			annotations: writes({ destructive: true, idempotent: true }),
		},
		(input) => run(() => ops.delete(input.id)),
	);

	mcp.registerTool(
		"set_visibility",
		{
			description: "Make a page public or private, and set or clear its password. Either way, every share link handed out so far stops working, so calling it with the page's current visibility revokes them.",
			inputSchema: z.object({
				id,
				visibility: z.enum(["public", "private"]),
				password: password.describe("A password for a private page (8+ characters). Omit to keep a private page's current password; an empty string clears it. Making a page public always drops it."),
			}),
			// Revoking share links can't be undone, and each call revokes the ones made since the last.
			annotations: writes({ destructive: true, idempotent: false }),
		},
		(input) => run(() => ops.setVisibility(input.id, input.visibility, input.password)),
	);

	mcp.registerTool(
		"share_link",
		{
			description: "A link that opens a private page without signing in or a password, until it expires. For a public page it's just the URL. set_visibility and rollback_page revoke these.",
			inputSchema: z.object({ id, ttl: z.union([z.string(), z.number()]).optional().describe(`How long the link works: "2h", "7d" (up to ${durationText(LIMITS.maxTtl)}); defaults to ${durationText(LIMITS.temporaryTtl)}`) }),
			// Stores nothing, but hands out access to a private page, so it isn't read-only.
			annotations: writes({ destructive: false, idempotent: false }),
		},
		(input) => run(() => ops.shareLink(input.id, input.ttl)),
	);

	mcp.registerTool(
		"list_versions",
		{
			description: `List the versions a page keeps (the last ${LIMITS.keptVersions}, newest first), and which one it's serving.`,
			inputSchema: z.object({ id }),
			annotations: READ,
		},
		(input) => run(() => ops.versions(input.id)),
	);

	mcp.registerTool(
		"diff_versions",
		{
			description:
				"Which files differ between two kept versions of a page: the paths added, removed and changed, and how many are unchanged. With no versions given, compares the version being served with the one before it. Use read_file with version to see a changed file's old content.",
			inputSchema: z.object({
				id,
				from: z.number().int().optional().describe("The older version, from list_versions; defaults to the kept version just before to"),
				to: z.number().int().optional().describe("The newer version; defaults to the one being served"),
			}),
			annotations: READ,
		},
		(input) => run(() => ops.diff(input.id, input.from, input.to)),
	);

	mcp.registerTool(
		"rollback_page",
		{
			description: "Serve one of a page's kept versions again, e.g. to undo an update. The URL and expiry stay the same; a later update_page still adds a new version on top. On a private page it revokes every pass and share link handed out so far.",
			inputSchema: z.object({ id, version: z.number().int().describe("A version number from list_versions") }),
			annotations: writes({ destructive: false, idempotent: true }),
		},
		(input) => run(() => ops.rollback(input.id, input.version)),
	);

	mcp.registerTool(
		"list_pages",
		{
			description: `Find live pages, newest-updated first. Each row has the id, url, label, kind, updatedAt and expiresAt (null: permanent), and for a mockup set how many options are pending, picked and rejected; get_page has the rest. Returns ${LIST_LIMITS.default} rows unless given a limit; when nextCursor isn't null, pass it as cursor for the next ones. Also returns storage usage.`,
			inputSchema: z.object({
				query: z.string().optional().describe('Part of a label or id, e.g. "report"; ASCII letters match in either case'),
				agent: z.string().optional().describe('Only pages published by this agent, e.g. "claude-code"'),
				kind: z.enum(["page", "mockup"]).optional().describe('"mockup" for mockup sets only, "page" for everything else'),
				project: z.string().optional().describe("Only mockup sets of this project"),
				limit: z.number().int().min(1).max(LIST_LIMITS.max).optional().describe(`How many rows, 1 to ${LIST_LIMITS.max}; defaults to ${LIST_LIMITS.default}`),
				cursor: z.string().optional().describe("The nextCursor of the previous call, to continue the list"),
			}),
			annotations: READ,
		},
		(input) => run(() => ops.list(input)),
	);

	mcp.registerTool(
		"get_page",
		{
			description:
				"One page's details: url, label, agent, created/updated/expiry times, version, visibility, and its files' paths and sizes. For a mockup set, also each option with its verdict and note. Use it before changing a page you didn't publish in this session; read_file reads a file's content.",
			inputSchema: z.object({ id }),
			annotations: READ,
		},
		(input) => run(() => ops.get(input.id)),
	);

	mcp.registerTool(
		"read_file",
		{
			description: `Read one file of a page back, from the version it serves or an older kept one, e.g. to patch a page another session published. Returns its content as text (encoding "utf8"), or base64 (encoding "base64") for images and other binary files. Files over ${bytesText(READ_LIMIT)} are refused; get_page lists paths and sizes.`,
			inputSchema: z.object({
				id,
				path: z.string().describe('The file\'s path inside the page, as get_page lists it, e.g. "index.html" or "css/app.css"'),
				version: z.number().int().optional().describe("A kept version from list_versions; defaults to the one being served"),
			}),
			annotations: READ,
		},
		(input) => run(() => ops.readFile(input.id, input.path, input.version)),
	);

	mcp.registerTool(
		"rename_page",
		{
			description: "Change the label of a page or mockup set, as shown in list_pages and the dashboard. The URL stays the same.",
			inputSchema: z.object({ id, label: z.string().describe("The new label; an empty string clears it") }),
			annotations: writes({ destructive: false, idempotent: true }),
		},
		(input) => run(() => ops.edit(input.id, { label: input.label })),
	);

	return mcp;
}

/** The MCP server at /mcp. The caller has already checked the token. */
export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext, ops: Operations): Promise<Response> {
	const handler = createMcpHandler(() => server(ops, env.PAGES_HOST), {
		route: "/mcp",
		allowedHostnames: [env.PAGES_HOST],
		corsOptions: false,
		responseMode: "json",
	});
	if (request.method !== "POST") return handler(request, env, ctx);
	// The MCP SDK stops reading a body at 4 MiB, and agents doesn't pass a larger
	// maxRequestBodySize on to the lane that serves 2025-era clients. A page can
	// be 50 MB, so parse the body here, under the API's own size cap: the SDK
	// doesn't limit a parsedBody. Malformed JSON gets the SDK's parse error; it's
	// sent an empty body for that, since a long one would get its 4 MiB refusal.
	const body = await new Response(limitedBody(request)).text();
	let parsedBody: unknown;
	try {
		parsedBody = JSON.parse(body);
	} catch {
		return handler(new Request(request, { body: "" }), env, ctx);
	}
	return handler.fetch(request, { parsedBody });
}
