import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import * as tools from "../extensions/powersa-tools.js";
import {
	type RunMeta,
	acquireSlot,
	createRun,
	eventsFile,
	formatTable,
	inboxHasWork,
	listRuns,
	postInbox,
	readReport,
	readState,
	resolveRef,
	takeInbox,
	tryLock,
} from "../bin/powersa-runs.ts";
import { ASK_PREFIX, PROGRESS_KEY, type PiRecord, createSession } from "../bin/powersa-supervisor.ts";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "powersa-"));
	process.env["POWERSA_HOME"] = tmp;
});

afterEach(() => {
	delete process.env["POWERSA_HOME"];
	fs.rmSync(tmp, { recursive: true, force: true });
});

function makeRun(id: string, name = `scout-${id}`, createdAt = new Date().toISOString()): RunMeta {
	const meta: RunMeta = { id, name, role: "scout", task: "find X", cwd: tmp, model: "m", interactive: true, createdAt };
	createRun(meta);
	return meta;
}

function events(): Array<Record<string, unknown>> {
	if (!fs.existsSync(eventsFile())) return [];
	return fs
		.readFileSync(eventsFile(), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("run store", () => {
	test("resolves runs by id, by latest name, and by unique id prefix", () => {
		makeRun("aaa111", "alpha", "2026-01-01T00:00:00Z");
		makeRun("aab222", "alpha", "2026-01-02T00:00:00Z");
		makeRun("bbb333", "beta", "2026-01-03T00:00:00Z");
		const runs = listRuns();
		expect(resolveRef("bbb333", runs).meta.name).toBe("beta");
		expect(resolveRef("alpha", runs).meta.id).toBe("aab222");
		expect(resolveRef("b", runs).meta.id).toBe("bbb333");
		expect(() => resolveRef("aa", runs)).toThrow(/several runs/);
		expect(() => resolveRef("zzz", runs)).toThrow(/no run matches/);
	});

	test("inbox returns messages oldest first and removes them", () => {
		makeRun("abc123");
		postInbox("abc123", { kind: "reply", text: "yes" });
		expect(inboxHasWork("abc123")).toBe(false);
		postInbox("abc123", { kind: "send", text: "one" });
		postInbox("abc123", { kind: "steer", text: "two" });
		expect(inboxHasWork("abc123")).toBe(true);
		expect(takeInbox("abc123").map((m) => m.text)).toEqual(["yes", "one", "two"]);
		expect(takeInbox("abc123")).toEqual([]);
	});

	test("a lock held by a live process blocks, a dead holder's lock is replaced", () => {
		const file = path.join(tmp, "lock");
		fs.writeFileSync(file, String(process.ppid));
		expect(tryLock(file)).toBe(false);
		fs.writeFileSync(file, "999999999");
		expect(tryLock(file)).toBe(true);
		expect(fs.readFileSync(file, "utf8")).toBe(String(process.pid));
	});

	test("slots are capped", () => {
		// Fill both slots with a live foreign pid so this process cannot re-take them.
		fs.mkdirSync(path.join(tmp, "slots"));
		fs.writeFileSync(path.join(tmp, "slots", "0"), String(process.ppid));
		expect(acquireSlot(2)).toBe(path.join(tmp, "slots", "1"));
		fs.writeFileSync(path.join(tmp, "slots", "1"), String(process.ppid));
		expect(acquireSlot(2)).toBeUndefined();
	});

	test("the table shows the pending question first", () => {
		const meta = makeRun("abc123");
		const table = formatTable(
			[
				{
					meta,
					state: {
						status: "waiting",
						updatedAt: meta.createdAt,
						turns: 3,
						toolCalls: 7,
						lastTool: "bash ls",
						question: { requestId: "q", text: "Which branch?", askedAt: meta.createdAt },
					},
				},
			],
			Date.parse(meta.createdAt) + 90_000,
		);
		expect(table.split("\n")[1]).toMatch(/^abc123\s+scout-abc123\s+scout\s+waiting\s+1m30s\s+3\s+7\s+-\s+asks: Which branch\?$/);
	});
});

describe("supervisor session", () => {
	function start(id: string) {
		const sent: Array<Record<string, unknown>> = [];
		const session = createSession(id, (command) => sent.push(command));
		const respond = (type: string, data: Record<string, unknown>) => {
			const request = sent.find((command) => command["type"] === type);
			session.handle({ type: "response", id: request?.["id"] as string, command: type, success: true, data });
		};
		return { session, sent, respond };
	}

	const assistant = (text: string, stopReason = "stop"): PiRecord => ({
		type: "turn_end",
		message: { role: "assistant", stopReason, content: [{ type: "text", text }] },
	});

	test("tracks tools, relays a question and its answer, and finishes with a report", async () => {
		makeRun("r1");
		const { session, sent, respond } = start("r1");
		respond("get_state", { sessionFile: "/s/r1.jsonl" });
		await flush();
		session.handle({ type: "agent_start" });
		session.handle({ type: "tool_execution_start", toolName: "bash", args: { command: "rg foo" } });
		session.handle({ type: "extension_ui_request", method: "setStatus", statusKey: PROGRESS_KEY, statusText: "found it" });
		session.handle({ type: "extension_ui_request", id: "ui-1", method: "input", title: `${ASK_PREFIX}Keep the old API?` });

		expect(readState("r1")).toMatchObject({
			status: "waiting",
			toolCalls: 1,
			lastTool: "bash rg foo",
			progress: "found it",
			sessionFile: "/s/r1.jsonl",
			question: { requestId: "ui-1", text: "Keep the old API?" },
		});
		expect(events().at(-1)).toMatchObject({ event: "asking", id: "r1", text: "Keep the old API?" });

		postInbox("r1", { kind: "reply", text: "yes" });
		session.poll();
		expect(sent.at(-1)).toEqual({ type: "extension_ui_response", id: "ui-1", value: "yes" });
		expect(readState("r1")).toMatchObject({ status: "running" });
		expect(readState("r1")?.question).toBeUndefined();

		session.handle(assistant("The answer is 42."));
		session.handle({ type: "agent_settled", aborted: false });
		await flush();
		respond("get_session_stats", { tokens: { total: 1234 }, cost: 0.01, sessionFile: "/s/r1.jsonl" });

		expect(await session.done).toBe("done");
		expect(readState("r1")).toMatchObject({ status: "done", turns: 1, tokens: 1234, cost: 0.01 });
		expect(readReport("r1")).toBe("The answer is 42.\n");
		expect(events().at(-1)).toMatchObject({ event: "done", text: "The answer is 42." });
	});

	test("follow-ups queue with the right streaming behaviour, and one that lands at settle keeps the run going", async () => {
		makeRun("r2");
		const { session, sent, respond } = start("r2");
		session.handle({ type: "agent_start" });
		postInbox("r2", { kind: "steer", text: "look in src/ instead" });
		postInbox("r2", { kind: "send", text: "then summarize" });
		session.poll();
		expect(sent.filter((c) => c["type"] === "prompt")).toEqual([
			{ type: "prompt", message: "look in src/ instead", streamingBehavior: "steer" },
			{ type: "prompt", message: "then summarize", streamingBehavior: "followUp" },
		]);

		session.handle(assistant("first report"));
		postInbox("r2", { kind: "send", text: "one more thing" });
		session.handle({ type: "agent_settled", aborted: false });
		await flush();
		respond("get_session_stats", {});
		await flush();

		expect(sent.at(-1)).toEqual({ type: "prompt", message: "one more thing", streamingBehavior: "followUp" });
		expect(readState("r2")?.status).not.toBe("done");
		expect(readReport("r2")).toBe("first report\n");
	});

	test("stop aborts a streaming run and ends it as stopped", async () => {
		makeRun("r3");
		const { session, sent, respond } = start("r3");
		session.handle({ type: "agent_start" });
		postInbox("r3", { kind: "stop" });
		postInbox("r3", { kind: "send", text: "discarded" });
		session.poll();
		expect(sent.at(-1)).toEqual({ type: "abort" });
		expect(sent.some((c) => c["message"] === "discarded")).toBe(false);

		session.handle(assistant("", "aborted"));
		session.handle({ type: "agent_settled", aborted: true });
		await flush();
		respond("get_session_stats", {});
		expect(await session.done).toBe("stopped");
		expect(events().at(-1)).toMatchObject({ event: "stopped" });
	});

	test("an agent error ends the run as failed", async () => {
		makeRun("r4");
		const { session, respond } = start("r4");
		session.handle({ type: "agent_start" });
		session.handle({
			type: "turn_end",
			message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limited", content: [] },
		});
		session.handle({ type: "agent_settled", aborted: false });
		await flush();
		respond("get_session_stats", {});
		expect(await session.done).toBe("failed");
		expect(readState("r4")).toMatchObject({ status: "failed", error: "429 rate limited" });
	});

	test("dialogs from other extensions are cancelled instead of stalling the run", () => {
		makeRun("r5");
		const { session, sent } = start("r5");
		session.handle({ type: "extension_ui_request", id: "ui-9", method: "confirm", title: "Allow rm?" });
		expect(sent.at(-1)).toEqual({ type: "extension_ui_response", id: "ui-9", cancelled: true });
		expect(readState("r5")?.status).toBe("queued");
	});

	test("the extension and the supervisor agree on the protocol constants", () => {
		expect(tools.ASK_PREFIX).toBe(ASK_PREFIX);
		expect(tools.PROGRESS_KEY).toBe(PROGRESS_KEY);
	});
});
