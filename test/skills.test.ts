import { describe, expect, it } from "vitest";
import { bytesText, LIMITS } from "../src/domain.ts";
import { mcp } from "./helpers.ts";
import mockups from "../skills/mockups/SKILL.md?raw";

// The skills in skills/ ship with the server, so they must name only tools it
// has and quote the limits it enforces.
const skills = { mockups };

describe.each(Object.entries(skills))("skills/%s", (_name, text) => {
	it("names only tools the MCP server registers", async () => {
		const { tools } = (await mcp("tools/list")) as { tools: { name: string }[] };
		const registered = new Set(tools.map((tool) => tool.name));
		const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((name) => !registered.has(name))).toEqual([]);
	});
});

describe("skills/mockups", () => {
	it("quotes the limits the server enforces", () => {
		expect(mockups).toContain(`Over ${bytesText(LIMITS.mockupBytes)} or ${LIMITS.pageFiles} files`);
		expect(mockups).toContain(`a page takes ${bytesText(LIMITS.pageBytes)}`);
	});
});
