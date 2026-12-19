import { describe, expect, test } from "vitest";

import { decideToolCall } from "../extensions/permission-gate.js";

// decideToolCall is deliberately UI-free: the fork exists because upstream's
// Yes/No prompt stalls unattended sessions. These tests call it with no
// context object at all — blocking must never depend on a dialog.

const CWD = "/Users/test/proj";

function blocked(toolName: string, input: unknown, cwd?: string) {
	const decision = decideToolCall(toolName, input, cwd);
	expect(decision).toBeDefined();
	expect(decision?.block).toBe(true);
	return decision?.reason ?? "";
}

function allowed(toolName: string, input: unknown, cwd?: string) {
	expect(decideToolCall(toolName, input, cwd)).toBeUndefined();
}

function bash(command: string) {
	return { command };
}

function write(path: string) {
	return { path, content: "data" };
}

function edit(path: string) {
	return { path, edits: [{ oldText: "a", newText: "b" }] };
}

describe("bash: dangerous commands blocked outright", () => {
	test.each([
		["rm -rf /tmp/cache"],
		["rm -fr dist"],
		["rm --recursive --force build"],
		["sudo rm -rf /"],
		["sudo apt-get install curl"],
		["chmod 777 /var/www"],
		["chown 777 /var/www"],
		['bash -c "rm -rf /tmp/x"'],
		["sh -c 'rm -rf x'"],
		['eval "rm -rf x"'],
		["echo $(rm -rf /)"],
		["echo `rm -rf /`"],
		["find . -exec rm -rf {} \\;"],
		["find . -execdir rm -rf {} +"],
		["ls && rm -rf x"],
		["cat a; rm -rf x"],
		["env FOO=1 rm -rf x"],
		["find . -type f | xargs rm -rf"],
	])("%s", (command) => {
		const reason = blocked("bash", bash(command));
		expect(reason).toContain("Dangerous command blocked");
	});
});

describe("bash: safe commands allowed", () => {
	test.each([
		["ls -la"],
		["rm notes.txt"],
		["rm -r build"],
		["rm -f notes.txt"],
		["chmod 755 script.sh"],
		["git status"],
		["command -v rm"],
		["env | sort"],
		["echo 'rm -rf /'"],
		["npm test"],
	])("%s", (command) => {
		allowed("bash", bash(command));
	});
});

describe("bash: malformed input blocked", () => {
	test.each([
		["empty command", {}],
		["blank command", { command: "   " }],
		["missing command", { timeout: 10 }],
		["non-positive timeout", { command: "ls", timeout: 0 }],
		["non-finite timeout", { command: "ls", timeout: Number.POSITIVE_INFINITY }],
	])("%s", (_label, input) => {
		const reason = blocked("bash", input);
		expect(reason).toContain("Malformed bash command");
	});
});

describe("write/edit: protected paths blocked", () => {
	test.each([
		[".git/config"],
		["node_modules/pkg/index.js"],
		[".env"],
		[".env.local"],
		[".env.production"],
	])("write %s", (path) => {
		const reason = blocked("write", write(path), CWD);
		expect(reason).toContain("Protected path blocked (write)");
	});

	test("edit .env", () => {
		const reason = blocked("edit", edit(".env"), CWD);
		expect(reason).toContain("Protected path blocked (edit)");
	});

	test("relative path resolving into .git via cwd", () => {
		const reason = blocked("write", write("config"), "/Users/test/proj/.git");
		expect(reason).toContain("resolves to /Users/test/proj/.git/config");
	});

	test("dot-dot escape into .git", () => {
		blocked("write", write("sub/../../.git/HEAD"), CWD);
	});

	test("home-tilde .env caught by basename", () => {
		blocked("write", write("~/.env"), CWD);
	});
});

describe("write/edit: safe targets allowed", () => {
	test.each([
		["src/index.ts"],
		[".env.example"],
		[".env.templates"],
		["docs/notes.md"],
	])("write %s", (path) => {
		allowed("write", write(path), CWD);
	});

	test("edit src/index.ts", () => {
		allowed("edit", edit("src/index.ts"), CWD);
	});
});

describe("write/edit: malformed input blocked", () => {
	test("write without content", () => {
		const reason = blocked("write", { path: "src/index.ts" });
		expect(reason).toContain("Malformed write input");
	});

	test("edit with malformed edits array", () => {
		const reason = blocked("edit", { path: "src/index.ts", edits: [{ oldText: 1 }] });
		expect(reason).toContain("Malformed edit input");
	});
});

describe("other tools", () => {
	test("powershell rejected before input inspection", () => {
		const reason = blocked("powershell", {});
		expect(reason).toContain("powershell");
	});

	test("read and grep pass through untouched", () => {
		allowed("read", { path: ".git/config" });
		allowed("grep", { pattern: "x" });
	});
});
