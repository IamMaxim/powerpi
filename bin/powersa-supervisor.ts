/**
 * The per-run supervisor: a detached process that drives one `pi --mode rpc`
 * child, mirrors its progress into runs/<id>/state.json, and delivers inbox
 * messages from the orchestrator (follow-ups, steering, answers, stop).
 *
 * The supervisor exits once the agent settles with nothing left to do; the pi
 * session file stays, so a later `powersa send` resumes the same conversation
 * in a fresh supervisor. Ownership of a run is the owner.pid lock: an exiting
 * supervisor releases it *before* its last inbox check, and the CLI starts a
 * new supervisor only after writing to the inbox and finding no owner. Either
 * the old owner sees the message or the CLI's new one does, so none is lost.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";

import {
	type InboxMessage,
	type RunMeta,
	type RunStatus,
	acquireOwner,
	acquireSlot,
	appendEvent,
	appendLog,
	inboxHasWork,
	oneLine,
	readMeta,
	readState,
	releaseOwner,
	rolesDir,
	sessionDir,
	takeInbox,
	unlock,
	updateState,
	writeReport,
} from "./powersa-runs.ts";

/** Title prefix that marks an ask_orchestrator dialog (see extensions/powersa-tools.ts). */
export const ASK_PREFIX = "[powersa] ";
/** Status key that report_progress writes through ctx.ui.setStatus. */
export const PROGRESS_KEY = "powersa";

interface ContentBlock {
	type: string;
	text?: string;
}

interface AgentMessage {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
	content?: ContentBlock[] | string;
}

/** One stdout record from pi in RPC mode. Only the fields powersa reads. */
export interface PiRecord {
	type: string;
	id?: string;
	command?: string;
	success?: boolean;
	error?: string;
	data?: Record<string, unknown>;
	toolName?: string;
	args?: Record<string, unknown>;
	message?: unknown;
	method?: string;
	title?: string;
	statusKey?: string;
	statusText?: string;
	attempt?: number;
	maxAttempts?: number;
	errorMessage?: string;
	aborted?: boolean;
}

export function describeTool(record: PiRecord): string {
	const args = record.args ?? {};
	const subject = ["command", "path", "pattern", "question", "note", "url"]
		.map((key) => args[key])
		.find((value) => typeof value === "string") as string | undefined;
	return subject ? `${record.toolName} ${oneLine(subject, 100)}` : String(record.toolName);
}

export function assistantText(message: AgentMessage | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content.trim();
	return (message.content ?? [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

export interface Session {
	/** Feed one stdout record from pi. */
	handle(record: PiRecord): void;
	/** Deliver pending inbox messages. Called on a timer while pi runs. */
	poll(): void;
	/** Mark the run failed from outside (pi crashed, spawn failed). */
	fail(reason: string): void;
	/** Resolves with the final status once the supervisor should close pi. */
	readonly done: Promise<RunStatus>;
}

/**
 * Protocol logic for one pi process, separated from process plumbing so it
 * can be driven by recorded events in tests. `send` writes one RPC command.
 */
export function createSession(id: string, send: (command: Record<string, unknown>) => void): Session {
	const initial = readState(id);
	let turns = initial?.turns ?? 0;
	let toolCalls = initial?.toolCalls ?? 0;
	let question = initial?.question;
	let lastAssistant: AgentMessage | undefined;
	let streaming = false;
	let stopping = false;
	let finished = false;
	let seq = 0;
	const pending = new Map<string, (record: PiRecord | undefined) => void>();

	let resolveDone!: (status: RunStatus) => void;
	const done = new Promise<RunStatus>((resolve) => (resolveDone = resolve));

	const meta = readMeta(id);
	const name = meta?.name ?? id;

	function request(command: Record<string, unknown>, timeoutMs = 10_000): Promise<PiRecord | undefined> {
		const requestId = `powersa-${++seq}`;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				pending.delete(requestId);
				resolve(undefined);
			}, timeoutMs);
			pending.set(requestId, (record) => {
				clearTimeout(timer);
				resolve(record);
			});
			send({ ...command, id: requestId });
		});
	}

	function finish(status: RunStatus, text: string): void {
		if (finished) return;
		finished = true;
		updateState(id, {
			status,
			question: undefined,
			error: status === "failed" ? oneLine(text, 500) : undefined,
		});
		appendEvent({ id, name, event: status === "done" ? "done" : status === "failed" ? "failed" : "stopped", text });
		resolveDone(status);
	}

	function answer(response: Record<string, unknown>): void {
		if (!question) return;
		send({ type: "extension_ui_response", id: question.requestId, ...response });
		question = undefined;
		updateState(id, { status: "running", question: undefined });
	}

	function deliver(message: InboxMessage): void {
		if (stopping || finished) return;
		const text = message.text ?? "";
		switch (message.kind) {
			case "send":
			case "steer":
				appendLog(id, message.kind === "steer" ? "steer" : "in", text);
				// streamingBehavior is ignored when pi is idle, so it is always safe to set.
				send({ type: "prompt", message: text, streamingBehavior: message.kind === "steer" ? "steer" : "followUp" });
				return;
			case "reply":
				if (!question) {
					appendLog(id, "note", "ignored a reply: no question was pending");
					return;
				}
				appendLog(id, "reply", text);
				answer({ value: text });
				return;
			case "stop":
				stopping = true;
				takeInbox(id); // a stop discards everything queued behind it
				appendLog(id, "note", "stop requested");
				answer({ cancelled: true });
				if (streaming) send({ type: "abort" });
				else finish("stopped", "stopped while idle");
				return;
		}
	}

	function handleUi(record: PiRecord): void {
		const method = record.method;
		if (method === "input" && record.title?.startsWith(ASK_PREFIX) && record.id) {
			question = { requestId: record.id, text: record.title.slice(ASK_PREFIX.length), askedAt: new Date().toISOString() };
			updateState(id, { status: "waiting", question });
			appendLog(id, "ask", question.text);
			appendEvent({ id, name, event: "asking", text: question.text });
		} else if (method === "setStatus" && record.statusKey === PROGRESS_KEY) {
			updateState(id, { progress: record.statusText });
			if (record.statusText) appendLog(id, "note", record.statusText);
		} else if (method === "notify" && typeof record.message === "string") {
			appendLog(id, "notify", record.message);
		} else if ((method === "select" || method === "confirm" || method === "input" || method === "editor") && record.id) {
			// Nobody can answer another extension's dialog; cancelling beats stalling forever.
			send({ type: "extension_ui_response", id: record.id, cancelled: true });
			appendLog(id, "note", `auto-cancelled ${method} dialog: ${record.title ?? ""}`);
		}
	}

	async function settle(): Promise<void> {
		const stats = (await request({ type: "get_session_stats" }))?.data;
		if (stats) {
			const tokens = (stats["tokens"] as { total?: number } | undefined)?.total;
			updateState(id, {
				tokens,
				cost: typeof stats["cost"] === "number" ? stats["cost"] : undefined,
				sessionFile: typeof stats["sessionFile"] === "string" ? stats["sessionFile"] : undefined,
			});
		}
		if (finished) return;
		if (stopping) return finish("stopped", "stopped by orchestrator");

		const text = assistantText(lastAssistant);
		if (text) writeReport(id, text);
		if (inboxHasWork(id)) {
			// Follow-ups arrived while the agent was finishing: keep going in this process.
			poll();
			return;
		}
		if (lastAssistant?.stopReason === "error") return finish("failed", lastAssistant.errorMessage ?? "agent error");
		if (lastAssistant?.stopReason === "aborted") return finish("stopped", "aborted");
		finish("done", text || "(the agent ended without a final message)");
	}

	function poll(): void {
		if (finished) return;
		for (const message of takeInbox(id)) deliver(message);
	}

	function handle(record: PiRecord): void {
		switch (record.type) {
			case "response":
				if (record.id && pending.has(record.id)) {
					pending.get(record.id)!(record);
					pending.delete(record.id);
				} else if (record.success === false) {
					appendLog(id, "error", `${record.command}: ${record.error}`);
				}
				return;
			case "agent_start":
				streaming = true;
				return;
			case "tool_execution_start": {
				toolCalls++;
				const lastTool = describeTool(record);
				updateState(id, { toolCalls, lastTool });
				appendLog(id, "tool", lastTool);
				return;
			}
			case "tool_execution_end":
				// ask_orchestrator can also end by its own timeout; drop the stale question.
				if (record.toolName === "ask_orchestrator" && question) {
					question = undefined;
					updateState(id, { status: "running", question: undefined });
				}
				return;
			case "turn_end": {
				turns++;
				const message = record.message as AgentMessage | undefined;
				if (message?.role === "assistant") lastAssistant = message;
				updateState(id, { turns });
				return;
			}
			case "extension_ui_request":
				handleUi(record);
				return;
			case "auto_retry_start":
				appendLog(id, "retry", `attempt ${record.attempt}/${record.maxAttempts}: ${record.errorMessage ?? ""}`);
				return;
			case "extension_error":
				appendLog(id, "error", `extension: ${record.error ?? ""}`);
				return;
			case "agent_settled":
				streaming = false;
				void settle();
				return;
		}
	}

	void request({ type: "get_state" }).then((record) => {
		const sessionFile = record?.data?.["sessionFile"];
		if (typeof sessionFile === "string") updateState(id, { sessionFile });
	});

	return {
		handle,
		poll,
		fail: (reason) => finish("failed", reason),
		done,
	};
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for a concurrency slot. Returns undefined if a stop arrived meanwhile. */
async function waitForSlot(id: string, extra: string[]): Promise<string | undefined> {
	let announced = false;
	for (;;) {
		const slot = acquireSlot();
		if (slot) return slot;
		if (!announced) {
			appendLog(id, "note", "queued: all concurrency slots are busy (POWERSA_MAX)");
			announced = true;
		}
		for (const message of takeInbox(id)) {
			if (message.kind === "stop") return undefined;
			if ((message.kind === "send" || message.kind === "steer") && message.text) extra.push(message.text);
		}
		await sleep(1000);
	}
}

/** Run pi once for this run: from (re)start until the agent settles with nothing queued. */
async function runPi(meta: RunMeta): Promise<void> {
	const id = meta.id;
	const initial = readState(id);
	const resume = initial?.sessionFile;
	const texts = takeInbox(id)
		.filter((message) => (message.kind === "send" || message.kind === "steer") && message.text)
		.map((message) => message.text!);
	if (!resume) texts.unshift(meta.task);
	if (texts.length === 0) return;

	updateState(id, { status: "queued" });
	const slot = await waitForSlot(id, texts);
	if (!slot) {
		updateState(id, { status: "stopped" });
		appendEvent({ id, name: meta.name, event: "stopped", text: "stopped while queued" });
		return;
	}

	try {
		const prompt = texts.join("\n\n");
		updateState(id, { status: "running", error: undefined, progress: undefined, question: undefined });
		appendEvent({ id, name: meta.name, event: "started", text: resume ? `follow-up: ${prompt}` : prompt });
		appendLog(id, "in", prompt);

		const args = [
			"--mode",
			"rpc",
			"--session-dir",
			sessionDir(),
			"--append-system-prompt",
			path.join(rolesDir(), `${meta.role}.md`),
			"--model",
			meta.model,
			...(resume ? ["--session", resume] : []),
		];
		const env: NodeJS.ProcessEnv = { ...process.env, POWERSA_RUN_ID: id };
		if (!meta.interactive) env["POWERSA_NO_ASK"] = "1";
		const child = spawn("pi", args, { cwd: meta.cwd, stdio: ["pipe", "pipe", "inherit"], env });

		const session = createSession(id, (command) => {
			if (child.stdin.writable) child.stdin.write(JSON.stringify(command) + "\n");
		});
		const exited = new Promise<number | null>((resolve) => {
			child.on("error", (error) => {
				session.fail(`failed to spawn pi: ${error.message}`);
				resolve(null);
			});
			child.on("close", (code) => resolve(code));
		});

		// Split on LF only: pi warns that generic line readers mis-split JSONL
		// on U+2028/U+2029 inside JSON strings.
		let buffer = "";
		child.stdout.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					session.handle(JSON.parse(line) as PiRecord);
				} catch (error) {
					appendLog(id, "error", `bad record from pi: ${(error as Error).message}`);
				}
			}
		});

		const onSignal = (): void => {
			session.fail("supervisor was terminated");
			child.kill("SIGTERM");
		};
		process.once("SIGTERM", onSignal);
		process.once("SIGINT", onSignal);

		child.stdin.write(JSON.stringify({ type: "prompt", message: prompt }) + "\n");
		const timer = setInterval(() => session.poll(), 300);

		const first = await Promise.race([session.done.then(() => "done" as const), exited.then(() => "exited" as const)]);
		clearInterval(timer);
		if (first === "exited") session.fail(`pi exited unexpectedly (code ${await exited})`);
		child.stdin.end();
		const killer = setTimeout(() => child.kill("SIGTERM"), 15_000);
		await exited;
		clearTimeout(killer);
		process.off("SIGTERM", onSignal);
		process.off("SIGINT", onSignal);
	} finally {
		unlock(slot);
	}
}

export async function supervise(id: string): Promise<void> {
	const meta = readMeta(id);
	if (!meta || !acquireOwner(id)) return;
	for (;;) {
		try {
			await runPi(meta);
		} catch (error) {
			updateState(id, { status: "failed", error: `supervisor: ${(error as Error).message}` });
			appendEvent({ id, name: meta.name, event: "failed", text: `supervisor: ${(error as Error).message}` });
		} finally {
			releaseOwner(id);
		}
		// Release first, then look: see the header comment for why this order matters.
		if (!inboxHasWork(id) || !acquireOwner(id)) return;
	}
}
