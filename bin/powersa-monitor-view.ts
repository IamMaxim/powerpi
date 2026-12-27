/**
 * What `powersa monitor` shows: the run list, one run's trace, and the event
 * stream, as terminal lines. Pure functions over the files in ~/.pi/powersa
 * and the pi session file, with no terminal access, so they are testable
 * without a TTY. bin/powersa-monitor.ts owns polling, keys and the pi-tui wiring.
 *
 * The trace merges two sources. log.jsonl has what the supervisor chose to
 * keep (one line per tool call, notes, questions, retries). The pi session
 * file has everything else — tool arguments and results, thinking, the cost of
 * each assistant message — and outlives the supervisor, so finished runs stay
 * drillable. pi appends a session entry only once a message completes, so a
 * tool call the log shows as started but the session does not show yet is
 * still running.
 */
import * as fs from "node:fs";
import {
	type Color,
	type TerminalColorMode,
	rgbColor,
	styleText,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	BUSY,
	type LogEntry,
	type Run,
	type RunState,
	type RunStatus,
	type SwarmEvent,
	type SwarmEventKind,
	listRuns,
	maxConcurrent,
	oneLine,
	ownerAlive,
	runNote,
} from "./powersa-runs.ts";
import { describeTool } from "./powersa-supervisor.ts";

// ---------------------------------------------------------------- style

/** pitcock theme colors (themes/pitcock.json). */
const COLORS = {
	text: rgbColor(0xec, 0xeb, 0xe5),
	dim: rgbColor(0xa8, 0xa5, 0x9a),
	mute: rgbColor(0x6f, 0x6d, 0x64),
	error: rgbColor(0xff, 0x8a, 0x8a),
	accent: rgbColor(0xe8, 0xaa, 0x4e),
	warn: rgbColor(0xff, 0xac, 0x6e),
	talk: rgbColor(0xd4, 0xa3, 0xdf),
	success: rgbColor(0x7f, 0xc5, 0x81),
	info: rgbColor(0x71, 0xc5, 0xdf),
	selectedBg: rgbColor(0x31, 0x27, 0x19),
};

export interface Paint {
	text(text: string): string;
	dim(text: string): string;
	mute(text: string): string;
	error(text: string): string;
	accent(text: string): string;
	warn(text: string): string;
	talk(text: string): string;
	success(text: string): string;
	info(text: string): string;
	selectedBg(text: string): string;
	bold(text: string): string;
}

export function createPaint(mode: TerminalColorMode): Paint {
	const fg = (color: Color) => (text: string) => styleText(text, { fg: color }, mode);
	return {
		text: fg(COLORS.text),
		dim: fg(COLORS.dim),
		mute: fg(COLORS.mute),
		error: fg(COLORS.error),
		accent: fg(COLORS.accent),
		warn: fg(COLORS.warn),
		talk: fg(COLORS.talk),
		success: fg(COLORS.success),
		info: fg(COLORS.info),
		selectedBg: (text) => styleText(text, { bg: COLORS.selectedBg }, mode),
		bold: (text) => styleText(text, { bold: true }, mode),
	};
}

/** Truncate or pad to an exact visible width. */
const fit = (text: string, width: number): string => truncateToWidth(text, Math.max(0, width), "…", true);

const clock = (iso: string): string => {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? "        " : date.toTimeString().slice(0, 8);
};

const fmtTokens = (tokens: number | undefined): string => {
	if (tokens === undefined) return "-";
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Compact age for columns: 42s, 5m, 1h12m, 2d03h. */
const age = (ms: number): string => {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (seconds < 60) return `${seconds}s`;
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}h${String(minutes % 60).padStart(2, "0")}m` : `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`;
};

// ---------------------------------------------------------------- swarm

export type ViewStatus = RunStatus | "lost";

/** A run whose supervisor is gone (crash, kill -9, reboot). */
export function isLost(run: Run): boolean {
	return (BUSY.has(run.state.status) || run.state.status === "waiting") && !ownerAlive(run.meta.id);
}

export interface RunView {
	meta: Run["meta"];
	state: RunState;
	status: ViewStatus;
	ageMs: number;
	/** Time since the supervisor last reported anything. */
	idleMs: number;
	/** Running, but silent for longer than STALL_MS. */
	stalled: boolean;
	note: string;
}

export interface Swarm {
	runs: RunView[];
	running: number;
	max: number;
	asking: number;
	cost: number;
}

export const STALL_MS = 5 * 60_000;
const RECENT_MS = 12 * 3_600_000;
const FINISHED: ReadonlySet<ViewStatus> = new Set(["done", "failed", "stopped"]);

/** List order: what needs a human first; active runs oldest first, finished ones most recent first. */
const RANK: Record<ViewStatus, number> = { waiting: 0, lost: 1, running: 2, queued: 3, failed: 4, stopped: 5, done: 6 };

export function buildSwarm(nowMs = Date.now(), all = false): Swarm {
	const swarm: Swarm = { runs: [], running: 0, max: maxConcurrent(), asking: 0, cost: 0 };
	for (const run of listRuns()) {
		const active = BUSY.has(run.state.status) || run.state.status === "waiting";
		const idleMs = nowMs - Date.parse(run.state.updatedAt);
		if (!all && !active && idleMs > RECENT_MS) continue;
		const status: ViewStatus = isLost(run) ? "lost" : run.state.status;
		if (status === "running") swarm.running++;
		if (status === "waiting") swarm.asking++;
		if (run.state.cost !== undefined) swarm.cost += run.state.cost;
		swarm.runs.push({
			meta: run.meta,
			state: run.state,
			status,
			ageMs: nowMs - Date.parse(run.meta.createdAt),
			idleMs,
			stalled: status === "running" && idleMs > STALL_MS,
			note: runNote(run.state),
		});
	}
	const stamp = (view: RunView): number => Date.parse(FINISHED.has(view.status) ? view.state.updatedAt : view.meta.createdAt);
	swarm.runs.sort((a, b) => RANK[a.status] - RANK[b.status] || stamp(a) - stamp(b));
	return swarm;
}

// ---------------------------------------------------------------- status presentation

const GLYPH: Record<ViewStatus, string> = { queued: "○", running: "●", waiting: "●", done: "✓", failed: "✗", stopped: "■", lost: "✗" };
const STATUS_COLOR: Record<ViewStatus, keyof Paint> = {
	queued: "mute",
	running: "accent",
	waiting: "warn",
	done: "success",
	failed: "error",
	stopped: "mute",
	lost: "error",
};

function statusStyle(paint: Paint, status: ViewStatus): (text: string) => string {
	const color = paint[STATUS_COLOR[status]];
	return status === "waiting" || status === "lost" ? (text) => paint.bold(color(text)) : color;
}

function idleCell(run: RunView, paint: Paint): { text: string; style: (text: string) => string } {
	switch (run.status) {
		case "queued":
			return { text: "—", style: paint.mute };
		case "lost":
			return { text: `lost ${age(run.idleMs)}`, style: paint.error };
		case "done":
		case "failed":
		case "stopped":
			return { text: `end ${age(run.idleMs)}`, style: paint.dim };
		default:
			return run.stalled
				? { text: `stalled ${age(run.idleMs)}`, style: (text) => paint.bold(paint.warn(text)) }
				: { text: `idle ${age(run.idleMs)}`, style: paint.dim };
	}
}

// ---------------------------------------------------------------- run list

const ID_WIDTH = 6;
const STATUS_WIDTH = 7;
const MIN_NOTE = 24;

export interface ListRender {
	lines: string[];
	/** Run id → index in `lines`. */
	lineOf: Map<string, number>;
}

export function renderListHeader(swarm: Swarm, width: number, paint: Paint): string {
	const counts = new Map<ViewStatus, number>();
	for (const run of swarm.runs) counts.set(run.status, (counts.get(run.status) ?? 0) + 1);
	const parts = [paint.bold("powersa")];
	for (const status of Object.keys(RANK) as ViewStatus[]) {
		const count = counts.get(status);
		if (count) parts.push(statusStyle(paint, status)(`${GLYPH[status]} ${status} ${count}`));
	}
	const left = parts.join(paint.dim("  "));
	const right = paint.dim(`${swarm.running}/${swarm.max} slots  $${swarm.cost.toFixed(2)}`);
	const gap = width - visibleWidth(left) - visibleWidth(right);
	return gap < 2 ? fit(left, width) : left + " ".repeat(gap) + right;
}

export function renderList(swarm: Swarm, selectedId: string | undefined, width: number, paint: Paint): ListRender {
	const runs = swarm.runs;
	if (runs.length === 0) return { lines: [fit(paint.mute("no runs"), width)], lineOf: new Map() };

	const nameWidth = clamp(Math.max(...runs.map((run) => visibleWidth(run.meta.name))), 10, 26);
	const roleWidth = Math.max(...runs.map((run) => run.meta.role.length));
	const ageWidth = Math.max(...runs.map((run) => age(run.ageMs).length));
	const toolsWidth = Math.max(3, ...runs.map((run) => String(run.state.toolCalls).length));
	const costWidth = Math.max(7, ...runs.map((run) => (run.state.cost === undefined ? 0 : `$${run.state.cost.toFixed(4)}`.length)));
	const idle = new Map(runs.map((run) => [run.meta.id, idleCell(run, paint)]));
	const idleWidth = Math.max(...[...idle.values()].map((cell) => cell.text.length));

	// Dropped from the front as the terminal narrows: cost, tools, age, role, idle.
	const optional = [
		{ name: "cost", width: costWidth },
		{ name: "tools", width: toolsWidth },
		{ name: "age", width: ageWidth },
		{ name: "role", width: roleWidth },
		{ name: "idle", width: idleWidth },
	];
	const fixed = 2 + ID_WIDTH + nameWidth + STATUS_WIDTH;
	let kept = optional.length;
	const used = (): number => optional.slice(optional.length - kept).reduce((sum, column) => sum + column.width, 0);
	while (kept > 0 && width - fixed - used() - 2 * (kept + 3) < MIN_NOTE) kept--;
	const shown = new Set(optional.slice(optional.length - kept).map((column) => column.name));
	const noteWidth = width - fixed - used() - 2 * (kept + 3);

	const lines: string[] = [];
	const lineOf = new Map<string, number>();
	for (const run of runs) {
		const status = statusStyle(paint, run.status);
		const cells = [`${status(GLYPH[run.status])} ${paint.dim(run.meta.id)}`, fit(run.meta.name, nameWidth)];
		if (shown.has("role")) cells.push(paint.dim(fit(run.meta.role, roleWidth)));
		cells.push(status(fit(run.status, STATUS_WIDTH)));
		if (shown.has("age")) cells.push(paint.dim(fit(age(run.ageMs), ageWidth)));
		if (shown.has("idle")) {
			const cell = idle.get(run.meta.id)!;
			cells.push(cell.style(fit(cell.text, idleWidth)));
		}
		if (shown.has("tools")) cells.push(paint.dim(String(run.state.toolCalls).padStart(toolsWidth)));
		if (shown.has("cost")) cells.push(paint.dim(run.state.cost === undefined ? "-".padStart(costWidth) : `$${run.state.cost.toFixed(4)}`.padStart(costWidth)));
		const note = run.note.startsWith("asks:") ? paint.warn : run.note.startsWith("error:") ? paint.error : paint.dim;
		const line = `${cells.join("  ")}  ${note(fit(oneLine(run.note, 400), noteWidth))}`;
		lineOf.set(run.meta.id, lines.length);
		lines.push(run.meta.id === selectedId ? paint.selectedBg(line) : line);
	}
	return { lines, lineOf };
}

// ---------------------------------------------------------------- trace: data

export type ItemKind = "user" | "steer" | "says" | "think" | "tool" | "note" | "ask" | "reply" | "retry" | "error" | "notify" | "marker" | "report";

export interface TimelineItem {
	at: string;
	kind: ItemKind;
	/** Column after the glyph: a kind name, or the tool name. */
	label: string;
	title: string;
	/** Full text, shown when expanded. */
	body?: string | undefined;
	status?: "ok" | "err" | "run" | undefined;
	/** First line of a tool result. */
	detail?: string | undefined;
	cost?: number | undefined;
	/** Expanded by default. */
	open?: boolean | undefined;
}

export const itemKey = (item: TimelineItem): string => `${item.at}|${item.kind}|${item.label}|${item.title}`;

interface SessionBlock {
	type?: string | undefined;
	text?: string | undefined;
	thinking?: string | undefined;
	id?: string | undefined;
	name?: string | undefined;
	arguments?: unknown;
}

/** Fields of a session entry that the trace reads (docs/session-format.md). */
export interface SessionEntry {
	type?: string | undefined;
	timestamp?: string | undefined;
	message?:
		| {
				role?: string | undefined;
				content?: string | SessionBlock[] | undefined;
				toolCallId?: string | undefined;
				toolName?: string | undefined;
				isError?: boolean | undefined;
				stopReason?: string | undefined;
				errorMessage?: string | undefined;
				usage?: { cost?: { total?: number } } | undefined;
		  }
		| undefined;
}

const BODY_LIMIT = 4000;
const cap = (text: string): string => (text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}\n… ${text.length - BODY_LIMIT} more characters` : text);
const firstLine = (text: string, max: number): string => oneLine(text.trim().split("\n", 1)[0] ?? "", max);

const blocksText = (content: string | SessionBlock[] | undefined): string =>
	typeof content === "string"
		? content
		: (content ?? [])
				.filter((block) => block.type === "text" && typeof block.text === "string")
				.map((block) => block.text)
				.join("\n");

/**
 * Read complete entries from `from` on. Returns the new byte offset and, when
 * the file shrank (replaced by a new session), `restarted` with everything.
 */
export function readSessionEntries(file: string, from = 0): { entries: SessionEntry[]; offset: number; restarted: boolean } {
	let buffer: Buffer;
	try {
		const fd = fs.openSync(file, "r");
		const size = fs.fstatSync(fd).size;
		const restarted = size < from;
		if (restarted) from = 0;
		buffer = Buffer.alloc(size - from);
		fs.readSync(fd, buffer, 0, buffer.length, from);
		fs.closeSync(fd);
		return parseEntries(buffer.toString("utf8"), from, restarted);
	} catch {
		return { entries: [], offset: from, restarted: false };
	}
}

function parseEntries(text: string, from: number, restarted: boolean): { entries: SessionEntry[]; offset: number; restarted: boolean } {
	const end = text.lastIndexOf("\n");
	if (end < 0) return { entries: [], offset: from, restarted };
	const entries: SessionEntry[] = [];
	for (const line of text.slice(0, end).split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as SessionEntry);
		} catch {
			// A line pi is still writing, or debris; the next read picks up the rest.
		}
	}
	return { entries, offset: from + Buffer.byteLength(text.slice(0, end + 1)), restarted };
}

function blockItem(at: string, block: SessionBlock): TimelineItem | undefined {
	if (block.type === "thinking" && block.thinking?.trim()) {
		return { at, kind: "think", label: "thinking", title: oneLine(block.thinking, 200), body: block.thinking };
	}
	if (block.type === "text" && block.text?.trim()) {
		return { at, kind: "says", label: "says", title: oneLine(block.text, 200), body: block.text };
	}
	if (block.type === "toolCall") {
		const name = block.name ?? "tool";
		const args = (block.arguments ?? {}) as Record<string, unknown>;
		const described = describeTool({ type: "tool_execution_start", toolName: name, args });
		return {
			at,
			kind: "tool",
			label: name,
			title: described.startsWith(name) ? described.slice(name.length).trim() : described,
			status: "run",
			body: Object.keys(args).length ? JSON.stringify(args, null, 2) : undefined,
		};
	}
	return undefined;
}

/** Items for the session entries read so far, plus how many tool calls they contain. */
export function itemsFromSession(entries: SessionEntry[]): { items: TimelineItem[]; toolCalls: number } {
	const items: TimelineItem[] = [];
	const calls = new Map<string, TimelineItem>();
	let prompts = 0;
	for (const entry of entries) {
		const message = entry.message;
		const at = entry.timestamp ?? "";
		if (entry.type !== "message" || !message) continue;
		if (message.role === "user") {
			const text = blocksText(message.content);
			items.push({ at, kind: "user", label: prompts++ === 0 ? "task" : "follow-up", title: oneLine(text, 200), body: text });
		} else if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? message.content : [{ type: "text", text: typeof message.content === "string" ? message.content : "" }];
			let last: TimelineItem | undefined;
			for (const block of blocks) {
				const item = blockItem(at, block);
				if (!item) continue;
				if (item.kind === "tool" && block.id) calls.set(block.id, item);
				else last = item; // the message's cost shows on its last thinking or text
				items.push(item);
			}
			if (last && message.usage?.cost?.total) last.cost = message.usage.cost.total;
			if (message.stopReason === "error") {
				items.push({ at, kind: "error", label: "error", title: oneLine(message.errorMessage ?? "agent error", 300), body: message.errorMessage });
			}
		} else if (message.role === "toolResult") {
			const text = blocksText(message.content);
			const status = message.isError ? "err" : "ok";
			const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
			const lines = text.trim().split("\n").length;
			const detail = status === "err" || lines === 1 ? firstLine(text, 200) || undefined : `${lines} lines`;
			if (call) {
				call.status = status;
				call.detail = detail;
				call.body = [call.body, text].filter(Boolean).join("\n\n");
			} else {
				items.push({ at, kind: "tool", label: message.toolName ?? "tool", title: "", status, detail, body: text });
			}
		}
	}
	return { items, toolCalls: calls.size };
}

const LOG_LABELS: Record<string, ItemKind> = { in: "user", steer: "steer", tool: "tool", note: "note", ask: "ask", reply: "reply", retry: "retry", error: "error", notify: "notify" };
const EXPANDABLE: ReadonlySet<string> = new Set(["in", "steer", "note", "ask", "reply", "error"]);

/**
 * Items from log.jsonl. With a session, prompts are already user messages there
 * and the first `session.toolCalls` tool lines are its tool calls; the rest are
 * still running.
 */
export function itemsFromLog(log: LogEntry[], session: { toolCalls: number } | undefined): TimelineItem[] {
	const items: TimelineItem[] = [];
	let tools = 0;
	let prompts = 0;
	for (const entry of log) {
		const text = entry.text;
		if (session && (entry.kind === "in" || entry.kind === "steer")) continue;
		if (entry.kind === "tool") {
			if (session && tools++ < session.toolCalls) continue;
			const space = text.indexOf(" ");
			items.push({
				at: entry.at,
				kind: "tool",
				label: space < 0 ? text : text.slice(0, space),
				title: space < 0 ? "" : text.slice(space + 1),
				status: session ? "run" : undefined,
			});
			continue;
		}
		items.push({
			at: entry.at,
			kind: LOG_LABELS[entry.kind] ?? "marker",
			label: entry.kind === "in" ? (prompts++ === 0 ? "task" : "follow-up") : entry.kind,
			title: oneLine(text, 200),
			body: EXPANDABLE.has(entry.kind) ? text : undefined,
		});
	}
	return items;
}

/** Everything in time order, with the report last. */
export function buildTimeline(parts: TimelineItem[], report: string | undefined, reportAt: string): TimelineItem[] {
	const items = [...parts].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
	if (report) items.push({ at: reportAt, kind: "report", label: "report", title: oneLine(report, 200), body: report, open: true });
	return items;
}

// ---------------------------------------------------------------- trace: lines

const KIND_GLYPH: Record<ItemKind, string> = { user: "❯", steer: "↪", says: "»", think: "~", tool: "▸", note: "◆", ask: "?", reply: "↩", retry: "↻", error: "✗", notify: "i", marker: "·", report: "¶" };
const KIND_COLOR: Record<ItemKind, keyof Paint> = {
	user: "accent",
	steer: "accent",
	says: "text",
	think: "mute",
	tool: "info",
	note: "info",
	ask: "warn",
	reply: "talk",
	retry: "warn",
	error: "error",
	notify: "info",
	marker: "mute",
	report: "success",
};
const TIME_WIDTH = 8;
/** Body indent: time, space, glyph, space, then the label column. */
const INDENT = TIME_WIDTH + 4;

export function renderTraceHeader(run: RunView, width: number, paint: Paint): string[] {
	const { meta, state } = run;
	const idle = idleCell(run, paint);
	const summary = [
		paint.dim(meta.id),
		paint.bold(meta.name),
		paint.dim(`· ${meta.role} ·`),
		statusStyle(paint, run.status)(`${GLYPH[run.status]} ${run.status}`),
		paint.dim(`· ${age(run.ageMs)} old ·`),
		idle.style(idle.text),
		...(run.stalled ? [paint.warn("· stalled?")] : []),
	];
	const facts = `${meta.cwd} · ${meta.model} · ${state.turns} turns · ${state.toolCalls} tools · ${fmtTokens(state.tokens)} tok${
		state.cost === undefined ? "" : ` · $${state.cost.toFixed(4)}`
	}`;
	const lines = [fit(summary.join(" "), width), fit(paint.dim(facts), width)];
	if (state.error) lines.push(fit(paint.error(`error: ${state.error}`), width));
	lines.push(fit(paint.mute(state.sessionFile ? `session ${state.sessionFile}` : "no session yet"), width));
	return lines;
}

export interface TraceRender {
	lines: string[];
	/** Item index → index in `lines`. */
	lineOf: Map<number, number>;
}

function suffix(item: TimelineItem, paint: Paint): string {
	if (item.kind === "tool") {
		if (item.status === "ok") return `${paint.success("✓")}${item.detail ? ` ${paint.dim(item.detail)}` : ""}`;
		if (item.status === "err") return `${paint.error("✗")}${item.detail ? ` ${paint.error(item.detail)}` : ""}`;
		return paint.accent("▸ running");
	}
	return item.cost === undefined ? "" : paint.mute(`$${item.cost.toFixed(4)}`);
}

export function renderTrace(items: TimelineItem[], expanded: ReadonlySet<string>, selected: number | undefined, width: number, paint: Paint): TraceRender {
	const labelWidth = clamp(Math.max(6, ...items.map((item) => visibleWidth(item.label))), 6, 14);
	const lines: string[] = [];
	const lineOf = new Map<number, number>();
	items.forEach((item, index) => {
		lineOf.set(index, lines.length);
		const color = paint[KIND_COLOR[item.kind]];
		const open = item.open === true || expanded.has(itemKey(item));
		const main = `${paint.dim(clock(item.at))} ${color(KIND_GLYPH[item.kind])} ${color(fit(item.label, labelWidth))} ${paint.text(item.title)}`;
		const trail = suffix(item, paint);
		const indicator = item.body && !item.open ? paint.mute(open ? "▾ " : "▸ ") : "  ";
		const line = fit(trail ? `${main}  ${trail}` : main, width - 2) + indicator;
		lines.push(index === selected ? paint.selectedBg(line) : line);
		if (open && item.body) {
			for (const wrapped of wrapTextWithAnsi(paint.dim(cap(item.body)), Math.max(10, width - INDENT))) {
				lines.push(fit(`${" ".repeat(INDENT)}${wrapped}`, width));
			}
		}
	});
	return { lines, lineOf };
}

// ---------------------------------------------------------------- events

const EVENT_COLOR: Record<SwarmEventKind, keyof Paint> = { started: "accent", asking: "warn", done: "success", failed: "error", stopped: "mute" };

export function renderEvents(events: SwarmEvent[], width: number, paint: Paint): string[] {
	return events.map((event) => {
		const name = event.name.includes(event.id) ? event.name : `${event.name} (${event.id})`;
		const text = event.text ? paint.dim(` — ${oneLine(event.text, 200)}`) : "";
		return fit(`${paint.dim(clock(event.at))} ${paint[EVENT_COLOR[event.event]](fit(event.event, 7))} ${paint.text(name)}${text}`, width);
	});
}
