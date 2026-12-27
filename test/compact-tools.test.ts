import {
	AssistantMessageComponent,
	type ExtensionAPI,
	initTheme,
	type Theme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, type Component, Text, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";

import compactTools, {
	installMessageTweaks,
	installToolRowGrouping,
	summarizeToolRun,
} from "../extensions/compact-tools.js";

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

function fakeToolRow(toolName: string, options: {
	expanded?: boolean;
	isPartial?: boolean;
	error?: boolean;
	hidden?: boolean;
	renderCount?: { value: number };
	lines?: string[];
} = {}): Component {
	const lines = options.lines ?? ["", `● ${toolName}`];
	return {
		toolName,
		toolCallId: `${toolName}-call`,
		expanded: options.expanded ?? false,
		isPartial: options.isPartial ?? false,
		result: { isError: options.error ?? false },
		hideComponent: options.hidden ?? false,
		outputPad: 1,
		render: () => {
			if (options.renderCount) options.renderCount.value++;
			return lines;
		},
		invalidate: () => {},
	} as unknown as Component;
}

describe("consecutive tool rows", () => {
	test("summarizes a run by tool", () => {
		expect(summarizeToolRun([
			{ toolName: "read" },
			{ toolName: "read" },
			{ toolName: "grep" },
		])).toBe("3 tool calls · Read ×2 · Grep ×1");
		expect(summarizeToolRun([
			{ toolName: "bash" },
			{ toolName: "bash" },
		])).toBe("2 Bash calls");
		expect(summarizeToolRun([
			{ toolName: "bash", isPartial: true },
			{ toolName: "read", result: { isError: true } },
		])).toBe("2 tool calls · Bash ×1 · Read ×1 · 1 running · 1 failed");
		expect(summarizeToolRun([
			{ toolName: "read" },
			{ toolName: "read" },
		], 2)).toBe("2 Read calls · 2 thinking blocks");
	});

	test("collapses hidden thinking-only assistant rows into the tool run", () => {
		const restore = installToolRowGrouping();
		try {
			const message = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hidden thought" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
				],
				stopReason: "toolUse",
			};
			const container = new Container();
			const assistant = new AssistantMessageComponent(message as never, true, undefined, "thinking...");
			const first = fakeToolRow("read");
			const second = fakeToolRow("grep");
			container.addChild(assistant);
			container.addChild(first);
			container.addChild(second);

			const collapsed = container.render(80);
			expect(collapsed).toHaveLength(2);
			expect(collapsed.join("\n")).not.toContain("thinking...");
			expect(collapsed[1]).toContain("2 tool calls · Read ×1 · Grep ×1 · 1 thinking block");

			(first as unknown as { expanded: boolean }).expanded = true;
			const expanded = container.render(80).join("\n");
			expect(expanded).toContain("thinking...");
			expect(expanded).toContain("● read");
			expect(expanded).toContain("● grep");

			const single = new Container();
			single.addChild(new AssistantMessageComponent(message as never, true, undefined, "thinking..."));
			single.addChild(fakeToolRow("read"));
			expect(single.render(80)[1]).toContain("1 Read call · 1 thinking block");

			const streaming = new Container();
			const live = new AssistantMessageComponent(message as never, true, undefined, "thinking...");
			live.updateContent(message as never, true);
			streaming.addChild(live);
			streaming.addChild(fakeToolRow("read"));
			streaming.addChild(fakeToolRow("grep"));
			const liveLines = streaming.render(80).join("\n");
			expect(liveLines).toContain("thinking...");
			expect(liveLines).toContain("2 tool calls · Read ×1 · Grep ×1");
		} finally {
			restore();
		}
	});

	test("collapses a consecutive run while collapsed and expands individual rows", () => {
		const restore = installToolRowGrouping();
		try {
			const container = new Container();
			const counts = [{ value: 0 }, { value: 0 }];
			const first = fakeToolRow("read", { renderCount: counts[0]! });
			const second = fakeToolRow("grep", { renderCount: counts[1]! });
			container.addChild(first);
			container.addChild(second);

			const collapsed = container.render(80);
			expect(collapsed).toHaveLength(2);
			expect(collapsed[0]).toBe("");
			expect(collapsed[1]).toContain("● 2 tool calls · Read ×1 · Grep ×1");
			expect(counts[0]!.value).toBe(0);
			expect(counts[1]!.value).toBe(0);

			(first as unknown as { expanded: boolean }).expanded = true;
			const expanded = container.render(80);
			expect(expanded).toEqual(["", "● read", "", "● grep"]);
			expect(counts[0]!.value).toBe(1);
			expect(counts[1]!.value).toBe(1);
		} finally {
			restore();
		}
	});

	test("merges across empty components but not across visible content", () => {
		const restore = installToolRowGrouping();
		try {
			const empty = { render: () => [], invalidate: () => {} } as Component;
			const acrossEmpty = new Container();
			acrossEmpty.addChild(fakeToolRow("read"));
			acrossEmpty.addChild(empty);
			acrossEmpty.addChild(fakeToolRow("read"));
			expect(acrossEmpty.render(80)).toEqual(["", " ● 2 Read calls"]);

			const acrossVisible = new Container();
			const visible = { render: () => ["interlude"], invalidate: () => {} } as Component;
			acrossVisible.addChild(fakeToolRow("read"));
			acrossVisible.addChild(visible);
			acrossVisible.addChild(fakeToolRow("grep"));
			expect(acrossVisible.render(80)).toEqual(["", "● read", "interlude", "", "● grep"]);
		} finally {
			restore();
		}
	});

	test("renders a live slab for running rows and collapses it when done", () => {
		let now = 1000;
		const restore = installToolRowGrouping(() => undefined, { now: () => now });
		try {
			const container = new Container();
			const completedCount = { value: 0 };
			const runningCount = { value: 0 };
			const completed = fakeToolRow("read", { renderCount: completedCount });
			const running = fakeToolRow("bash", {
				isPartial: true,
				renderCount: runningCount,
				lines: ["", " ● Bash(npm test)", "   └ tail output", "   Running… 1.2s"],
			});
			container.addChild(completed);
			container.addChild(running);

			const live = container.render(80);
			expect(live).toHaveLength(5);
			expect(live[0]).toBe("");
			expect(live[1]).toContain("2 tool calls · Read ×1 · Bash ×1 · 1 running · 0ms");
			expect(live[2]).toContain("▍ ● Bash(npm test)");
			expect(live[3]).toContain("tail output");
			expect(live[4]).toContain("Running… 1.2s");
			expect(completedCount.value).toBe(0);
			expect(runningCount.value).toBe(1);

			const firstHeader = live[1];
			now = 1500;
			const next = container.render(80);
			expect(next[1]).toContain("500ms");
			expect(next[1]).not.toBe(firstHeader);

			(running as unknown as { isPartial: boolean }).isPartial = false;
			const done = container.render(80);
			expect(done).toHaveLength(2);
			expect(done[1]).toContain("2 tool calls · Read ×1 · Bash ×1");
			expect(done[1]).not.toContain("running");
			expect(done.join("\n")).not.toContain("▍");
		} finally {
			restore();
		}
	});

	test("ticks renders while a live run is active", () => {
		vi.useFakeTimers();
		const restore = installToolRowGrouping();
		try {
			const requestRender = vi.fn();
			const container = new Container();
			const running = fakeToolRow("bash", { isPartial: true, lines: ["", " ● Bash"] });
			(running as unknown as { ui: { requestRender: () => void } }).ui = { requestRender };
			container.addChild(fakeToolRow("read"));
			container.addChild(running);
			container.render(80);
			vi.advanceTimersByTime(300);
			expect(requestRender).toHaveBeenCalledTimes(2);
			(running as unknown as { isPartial: boolean }).isPartial = false;
			container.render(80);
			vi.advanceTimersByTime(300);
			expect(requestRender).toHaveBeenCalledTimes(2);
		} finally {
			restore();
			vi.useRealTimers();
		}
	});

	test("restores the original container renderer", () => {
		const restore = installToolRowGrouping();
		const container = new Container();
		container.addChild(fakeToolRow("read"));
		container.addChild(fakeToolRow("grep"));
		try {
			expect(container.render(80)[1]).toContain("2 tool calls");
		} finally {
			restore();
		}
		expect(container.render(80)).toEqual(["", "● read", "", "● grep"]);
	});

	test("groups real ToolExecutionComponent rows", () => {
		const restore = installToolRowGrouping();
		try {
			const definition = {
				renderShell: "self" as const,
				renderCall: () => new Text("call", 0, 0),
				renderResult: () => new Text("result", 0, 0),
			};
			const ui = { requestRender: () => {} } as never;
			const container = new Container();
			for (const id of ["call-1", "call-2"]) {
				const row = new ToolExecutionComponent("read", id, { path: "a.ts" }, {}, definition as never, ui, "/tmp");
				row.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
				container.addChild(row);
			}

			const collapsed = container.render(80);
			expect(collapsed).toHaveLength(2);
			expect(collapsed[1]).toContain("2 Read calls");

			for (const child of container.children) {
				(child as ToolExecutionComponent).setExpanded(true);
			}
			const expanded = container.render(80).join("\n");
			expect(expanded).toContain("call");
			expect(expanded).toContain("result");
		} finally {
			restore();
		}
	});
});
