import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";

import searchTimeout, { isSearchCommand, SEARCH_TIMEOUT_SECONDS } from "../extensions/search-timeout.js";

type ToolCallHandler = (
	event: { toolName: string; input: Record<string, unknown> },
	ctx: { cwd: string },
) => unknown;

function captureToolCallHandler(): ToolCallHandler {
	let handler: ToolCallHandler | undefined;
	const pi = {
		on: (event: string, callback: ToolCallHandler) => {
			if (event === "tool_call") handler = callback;
		},
	} as unknown as ExtensionAPI;
	searchTimeout(pi);
	if (!handler) throw new Error("tool_call handler not registered");
	return handler;
}

describe("isSearchCommand", () => {
	test.each([
		"grep -r foo .",
		"rg foo src",
		"echo x | grep foo",
		"ls && rg foo src",
		"env FOO=1 grep foo file.txt",
		"sudo rg foo src",
		"timeout 10 rg foo src",
		"echo $(grep -r foo .)",
		"echo `rg foo src`",
		"/usr/bin/grep foo file.txt",
	])("%s", (command) => {
		expect(isSearchCommand(command)).toBe(true);
	});

	test.each([
		"ls -la",
		"npm test",
		"git grep foo",
		"echo grep",
		'echo "grep -r foo ."',
		"rgfoo bar",
	])("%s", (command) => {
		expect(isSearchCommand(command)).toBe(false);
	});
});

describe("bash timeout cap", () => {
	test("caps grep/rg commands", () => {
		const handler = captureToolCallHandler();
		for (const input of [{ command: "grep -r foo /" }, { command: "rg foo /", timeout: 3600 }]) {
			expect(handler({ toolName: "bash", input }, { cwd: "/" })).toBeUndefined();
			expect(input["timeout"]).toBe(SEARCH_TIMEOUT_SECONDS);
		}
	});

	test("keeps shorter timeouts and ignores non-search commands", () => {
		const handler = captureToolCallHandler();
		const short = { command: "rg foo src", timeout: 5 };
		handler({ toolName: "bash", input: short }, { cwd: "/" });
		expect(short.timeout).toBe(5);

		const other = { command: "npm test" };
		handler({ toolName: "bash", input: other }, { cwd: "/" });
		expect(other).not.toHaveProperty("timeout");

		expect(handler({ toolName: "read", input: {} }, { cwd: "/" })).toBeUndefined();
	});
});
