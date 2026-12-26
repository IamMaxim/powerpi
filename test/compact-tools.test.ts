import {
	AssistantMessageComponent,
	type ExtensionAPI,
	initTheme,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";

import compactTools, { installMessageTweaks } from "../extensions/compact-tools.js";

initTheme("dark");

describe("message tweaks extension", () => {
	test("does not replace executable tool definitions", () => {
		const registerTool = vi.fn();
		let shutdown: (() => void) | undefined;
		const pi = {
			on: (event: string, handler: () => void) => {
				if (event === "session_shutdown") shutdown = handler;
			},
			registerTool,
		} as unknown as ExtensionAPI;

		compactTools(pi);
		expect(registerTool).not.toHaveBeenCalled();
		shutdown?.();
	});
});

describe("transparent user messages", () => {
	const railTheme = {
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
		fg: (_color: string, text: string) => `\x1b[35m${text}\x1b[39m`,
	} as Theme;

	test("renders a compact bold rail without a background", () => {
		const restore = installMessageTweaks(() => railTheme);
		try {
			const lines = new UserMessageComponent("Review this change").render(40);
			const plain = lines.map((line) => line.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)/g, ""));
			expect(plain).toEqual(["", " ┃ Review this change", ""]);
			expect(lines[1]).toContain("\x1b[1m");
			expect(lines.join("\n")).not.toMatch(/\x1b\[(?:4[0-9]|10[0-7]|48;)/);
		} finally {
			restore();
		}
	});

	test("keeps wrapped message lines within the terminal width", () => {
		const restore = installMessageTweaks(() => railTheme);
		try {
			const lines = new UserMessageComponent("A deliberately long user message that must wrap cleanly").render(24);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(24);
			for (const line of lines.slice(1, -1)) expect(line).toContain("┃");
		} finally {
			restore();
		}
	});
});

describe("assistant-to-tool spacing", () => {
	test.each([
		[{ type: "text", text: "I will inspect this." }],
		[{ type: "thinking", thinking: "Inspecting the files" }],
	])("adds one trailing separator before the first tool", (visibleContent) => {
		const restore = installMessageTweaks();
		try {
			const message = {
				content: [visibleContent, { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.ts" } }],
				role: "assistant",
				stopReason: "toolUse",
			};
			const rendered = new AssistantMessageComponent(message as never).render(80);
			expect(rendered.at(-1)).toBe("");
			expect(rendered.at(-2)).not.toBe("");
		} finally {
			restore();
		}
	});

	test("does not create a separator for a tool-only assistant message", () => {
		const restore = installMessageTweaks();
		try {
			const message = {
				content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.ts" } }],
				role: "assistant",
				stopReason: "toolUse",
			};
			expect(new AssistantMessageComponent(message as never).render(80)).toEqual([]);
		} finally {
			restore();
		}
	});
});
