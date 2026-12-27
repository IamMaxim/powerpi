import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { type LogEntry, type RunMeta, type RunState, createRun, runDir } from "../bin/powersa-runs.ts";
import {
	type SessionEntry,
	type TimelineItem,
	buildSwarm,
	buildTimeline,
	createPaint,
	itemsFromLog,
	itemsFromSession,
	itemKey,
	readSessionEntries,
	renderEvents,
	renderList,
	renderListHeader,
	renderTrace,
} from "../bin/powersa-monitor-view.ts";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "powersa-monitor-"));
	process.env["POWERSA_HOME"] = tmp;
});

afterEach(() => {
	delete process.env["POWERSA_HOME"];
	fs.rmSync(tmp, { recursive: true, force: true });
});

const paint = createPaint("256color");
const plain = (line: string): string => stripTerminalSequences(line);
const NOW = Date.parse("2026-01-01T12:00:00Z");
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

/** Like the supervisor would leave it: createRun's initial state patched by updateState-like merges. */
function makeRun(id: string, state: Partial<RunState> & { createdAt?: string } = {}): void {
	const { createdAt, ...patch } = state;
	const meta: RunMeta = { id, name: `${id}-name`, role: "worker", task: "find X", cwd: tmp, model: "m", interactive: true, createdAt: createdAt ?? ago(60) };
	createRun(meta);
	fs.writeFileSync(path.join(runDir(id), "state.json"), JSON.stringify({ status: "queued", updatedAt: createdAt ?? ago(60), turns: 0, toolCalls: 0, ...patch }));
}

describe("swarm view", () => {
	test("orders runs by what needs attention, flags lost and stalled ones, and totals the swarm", () => {
		makeRun("done1", { status: "done", updatedAt: ago(13 * 60), cost: 1 }); // too old for the default filter
		makeRun("done2", { status: "done", createdAt: ago(600), updatedAt: ago(30), cost: 0.5 });
		makeRun("fail1", { status: "failed", createdAt: ago(300), updatedAt: ago(20) });
		makeRun("stop1", { status: "stopped", createdAt: ago(200), updatedAt: ago(10) });
		makeRun("queue", { status: "queued", createdAt: ago(5) });
		makeRun("run1", { status: "running", createdAt: ago(40), updatedAt: ago(1) });
		makeRun("stall", { status: "running", createdAt: ago(20), updatedAt: ago(7), cost: 0.25 });
		makeRun("wait1", { status: "waiting", createdAt: ago(72), updatedAt: ago(3), question: { requestId: "q", text: "Which?", askedAt: ago(3) } });
		makeRun("lost1", { status: "running", createdAt: ago(31), updatedAt: ago(12), cost: 0.25 });
		fs.writeFileSync(path.join(runDir("run1"), "owner.pid"), String(process.pid)); // a live supervisor
		fs.writeFileSync(path.join(runDir("stall"), "owner.pid"), String(process.pid));
		fs.writeFileSync(path.join(runDir("wait1"), "owner.pid"), String(process.pid));
		fs.writeFileSync(path.join(runDir("queue"), "owner.pid"), String(process.pid));
		fs.writeFileSync(path.join(runDir("lost1"), "owner.pid"), "999999999");

		const swarm = buildSwarm(NOW);
		expect(swarm.runs.map((run) => run.meta.id)).toEqual(["wait1", "lost1", "run1", "stall", "queue", "fail1", "stop1", "done2"]);		expect(swarm).toMatchObject({ asking: 1, running: 2, max: 6, cost: 1 });
		const byId = new Map(swarm.runs.map((run) => [run.meta.id, run]));
		expect(byId.get("stall")?.stalled).toBe(true);
		expect(byId.get("run1")?.stalled).toBe(false);
		expect(byId.get("lost1")?.status).toBe("lost");
		expect(byId.get("wait1")?.note).toBe("asks: Which?");
		expect(buildSwarm(NOW, true).runs.map((run) => run.meta.id)).toContain("done1");
	});
});

describe("run list", () => {
	test("rows adapt to the terminal width and never exceed it", () => {
		makeRun("wide01", { status: "waiting", updatedAt: ago(1), question: { requestId: "q", text: "Café 漢字 🧪 question?", askedAt: ago(1) } });
		makeRun("wide02", { status: "running", updatedAt: ago(0.5), lastTool: "bash rg -n 'foo' src" });
		for (const id of ["wide01", "wide02"]) fs.writeFileSync(path.join(runDir(id), "owner.pid"), String(process.pid));
		const swarm = buildSwarm(NOW);
		for (const width of [160, 100, 70]) {
			const { lines, lineOf } = renderList(swarm, "wide01", width, paint);
			expect(lines.every((line) => visibleWidth(line) === width)).toBe(true);
			expect([...lineOf.values()]).toEqual([0, 1]);
			expect(visibleWidth(renderListHeader(swarm, width, paint))).toBeLessThanOrEqual(width);
		}
		const wide = plain(renderList(swarm, "wide01", 160, paint).lines.join("\n"));
		const narrow = plain(renderList(swarm, "wide01", 70, paint).lines.join("\n"));
		expect(wide).toContain("worker");
		expect(wide).toContain("idle");
		expect(narrow).not.toContain("worker");
		expect(narrow).toContain("asks: Café 漢字 🧪");
		expect(plain(renderListHeader(swarm, 160, paint))).toMatch(/^powersa\s+● waiting 1\s+● running 1\s+1\/6 slots\s+\$0\.00$/);
	});
});

describe("trace", () => {
	const session: SessionEntry[] = [
		{ type: "session" },
		{ type: "message", timestamp: ago(10), message: { role: "user", content: "Find the flaky test." } },
		{
			type: "message",
			timestamp: ago(9),
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Read the test first." },
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "test/a.test.ts" } },
				],
				usage: { cost: { total: 0.002 } },
				stopReason: "toolUse",
			},
		},
		{ type: "message", timestamp: ago(8), message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "line 1\nline 2" }], isError: false } },
		{
			type: "message",
			timestamp: ago(7),
			message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "vitest run" } }], usage: { cost: { total: 0.003 } }, stopReason: "toolUse" },
		},
	];
	const log: LogEntry[] = [
		{ at: ago(10), kind: "in", text: "Find the flaky test." },
		{ at: ago(8.9), kind: "tool", text: "read test/a.test.ts" },
		{ at: ago(7), kind: "tool", text: "bash vitest run" },
		{ at: ago(6), kind: "tool", text: "ask_orchestrator Which branch?" },
		{ at: ago(6), kind: "note", text: "found it" },
		{ at: ago(5), kind: "ask", text: "Which branch?" },
	];
	const shape = (items: TimelineItem[]): string[] => items.map((item) => `${item.kind}:${item.label}:${item.status ?? ""}`);

	test("merges the session with the log without repeating prompts or finished tool calls", () => {
		const { items: fromSession, toolCalls } = itemsFromSession(session);
		const items = buildTimeline([...fromSession, ...itemsFromLog(log, { toolCalls })], "Done: it was the lock.", ago(4));
		expect(toolCalls).toBe(2);
		expect(shape(items)).toEqual(["user:task:", "think:thinking:", "tool:read:ok", "tool:bash:run", "tool:ask_orchestrator:run", "note:note:", "ask:ask:", "report:report:"]);
		const read = items[2]!;
		expect(read.title).toBe("test/a.test.ts"); // the tool name is the label, not repeated in the title
		expect(read.detail).toBe("2 lines"); // successful multi-line results summarize as a line count
		expect(read.body).toContain('{\n  "path": "test/a.test.ts"\n}');
		expect(read.body).toContain("line 2");
		expect(items[1]!.cost).toBe(0.002);
		expect(items.at(-1)!.open).toBe(true);
		const failed = itemsFromSession([
			{ type: "message", timestamp: ago(3), message: { role: "assistant", content: [{ type: "toolCall", id: "c9", name: "bash", arguments: { command: "rg foo" } }] } },
			{ type: "message", timestamp: ago(2), message: { role: "toolResult", toolCallId: "c9", toolName: "bash", content: [{ type: "text", text: "rg: no matches\nexit 1" }], isError: true } },
		]).items;
		expect(failed[0]).toMatchObject({ status: "err", detail: "rg: no matches" });
	});

	test("without a session the log alone drives the trace", () => {
		const items = itemsFromLog(
			[
				{ at: ago(5), kind: "in", text: "Do it" },
				{ at: ago(4), kind: "steer", text: "look in src/" },
				{ at: ago(3), kind: "tool", text: "bash ls" },
			],
			undefined,
		);
		expect(shape(items)).toEqual(["user:task:", "steer:steer:", "tool:bash:"]);
	});

	test("session files are read incrementally and from the start when replaced", () => {
		const file = path.join(tmp, "s.jsonl");
		fs.writeFileSync(file, '{"type":"message","timestamp":"a"}\n{"type":"message","timestamp":"b"}\n');
		const first = readSessionEntries(file);
		expect(first.entries.map((entry) => entry.timestamp)).toEqual(["a", "b"]);
		expect(first.offset).toBe(fs.statSync(file).size);
		fs.appendFileSync(file, '{"type":"message","timestamp":"c"}\n{"type":"message","timest');
		const second = readSessionEntries(file, first.offset);
		expect(second.entries.map((entry) => entry.timestamp)).toEqual(["c"]); // the partial line waits
		expect(second.restarted).toBe(false);
		fs.writeFileSync(file, '{"type":"message","timestamp":"new"}\n');
		const third = readSessionEntries(file, second.offset);
		expect(third.restarted).toBe(true);
		expect(third.entries.map((entry) => entry.timestamp)).toEqual(["new"]);
		expect(readSessionEntries(path.join(tmp, "missing.jsonl")).entries).toEqual([]);
	});

	test("rows expand under their item and stay within the width", () => {
		const items: TimelineItem[] = [
			{ at: ago(3), kind: "tool", label: "bash", title: "rg foo", status: "ok", detail: "3 matches", body: '{\n  "command": "rg foo"\n}\n\n3 matches\nfile1\nfile2\nfile3' },
			{ at: ago(2), kind: "ask", label: "ask", title: "Which branch?", body: "Which branch?" },
			{ at: ago(1), kind: "says", label: "says", title: "Done.", cost: 0.01 },
		];
		const collapsed = renderTrace(items, new Set(), undefined, 80, paint);
		expect(collapsed.lines).toHaveLength(3);
		expect(collapsed.lines.every((line) => visibleWidth(line) === 80)).toBe(true);
		expect(plain(collapsed.lines[0]!)).toMatch(/▸ bash\s+rg foo\s+✓ 3 matches\s+▸ $/); // collapsed: expandable
		expect(plain(collapsed.lines[1]!)).toMatch(/\? ask\s+Which branch\?\s+▸ $/);
		expect(plain(collapsed.lines[2]!)).toMatch(/» says\s+Done\.\s+\$0\.0100\s+$/);

		const expanded = renderTrace(items, new Set([itemKey(items[0]!)]), 0, 80, paint);
		expect(expanded.lineOf.get(1)).toBe(9);
		expect(plain(expanded.lines[2]!)).toContain('"command": "rg foo"');
		expect(plain(expanded.lines[8]!)).toContain("file3");
		expect(expanded.lines.every((line) => visibleWidth(line) === 80)).toBe(true);
	});
});

describe("events", () => {
	test("render one line each, within the width", () => {
		const lines = renderEvents([{ at: ago(1), id: "abc123", name: "scout-abc123", event: "asking", text: `Which branch? ${"x".repeat(200)}` }], 60, paint);
		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0]!)).toBe(60);
		expect(plain(lines[0]!)).toMatch(/^\d\d:\d\d:\d\d asking\s+scout-abc123 — Which branch\? x+…$/);
	});
});
