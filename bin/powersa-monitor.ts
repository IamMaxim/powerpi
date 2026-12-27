#!/usr/bin/env node
/**
 * powersa monitor — a read-only, full-screen view of the swarm, for the human
 * at the desk while Claude Code keeps driving it. The run list is the first
 * screen; ⏎ opens a run's trace (log.jsonl merged with the pi session file, see
 * powersa-monitor-view.ts); Tab shows the event stream. Nothing here writes to
 * a run: observing is the whole job.
 *
 * Everything is polled from ~/.pi/powersa once a second, re-parsing only what
 * changed (session files are read incrementally; they grow to megabytes). The
 * rendering is pi-tui's alt-screen TUI, the one pi itself runs in, so it
 * behaves the same under tmux and the same terminals.
 *
 * `--demo` seeds a throwaway POWERSA_HOME with runs in every state, because a
 * fresh machine has none, and animates one of them.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type Component,
	KeybindingsManager,
	ProcessTerminal,
	ScrollView,
	TUI_KEYBINDINGS,
	TuiAltScreen,
	VStack,
	getTerminalColorMode,
	isKeyRelease,
	matchesKey,
	setKeybindings,
	truncateToWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { type LogEntry, type RunState, type SwarmEvent, type SwarmEventKind, createRun, eventsFile, readReport, readState, runDir, updateState, writeReport } from "./powersa-runs.ts";
import {
	type ListRender,
	type RunView,
	type SessionEntry,
	type Swarm,
	type TimelineItem,
	type TraceRender,
	buildSwarm,
	buildTimeline,
	createPaint,
	itemKey,
	itemsFromLog,
	itemsFromSession,
	readSessionEntries,
	renderEvents,
	renderList,
	renderListHeader,
	renderTrace,
	renderTraceHeader,
} from "./powersa-monitor-view.ts";

type Screen = "list" | "trace" | "events";

interface State {
	screen: Screen;
	/** The screen Tab returns to from the events stream. */
	previous: Screen;
	all: boolean;
	swarm: Swarm;
	selectedId?: string | undefined;
	traceId?: string | undefined;
	traceSelected?: number | undefined;
	expanded: Set<string>;
	events: SwarmEvent[];
	items: TimelineItem[];
}

interface SessionCache {
	offset: number;
	entries: SessionEntry[];
}

const POLL_MS = 1000;
const EVENT_TAIL = 500;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function readJsonLines<T>(file: string): T[] {
	try {
		return fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as T);
	} catch {
		return [];
	}
}

/** Last complete lines of a file that only grows, without reading all of it. */
function readTail<T>(file: string, bytes: number): T[] {
	let text: string;
	let truncated = false;
	try {
		const fd = fs.openSync(file, "r");
		try {
			const size = fs.fstatSync(fd).size;
			truncated = size > bytes;
			const buffer = Buffer.alloc(Math.min(size, bytes));
			fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
			text = buffer.toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return [];
	}
	const lines = text.split("\n");
	if (truncated) lines.shift(); // a partial first line
	const out: T[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// A line still being written (or cut at a byte boundary) is skipped until the next poll.
		}
	}
	return out;
}

export async function monitor(options: { all: boolean; demo: boolean }): Promise<void> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		process.stderr.write("powersa monitor: needs a terminal; stdin and stdout must be a TTY\n");
		process.exit(1);
	}
	let ticker: NodeJS.Timeout | undefined;
	let timer: NodeJS.Timeout | undefined;
	const demoHome = options.demo ? seedDemo() : undefined;
	if (demoHome) ticker = demoHome.ticker;

	// The viewport binds PgUp/PgDn/Home/End to scrolling; each screen handles them itself instead.
	setKeybindings(
		new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.altScreen.pageUp": [],
			"tui.altScreen.pageDown": [],
			"tui.altScreen.top": [],
			"tui.altScreen.bottom": [],
		}),
	);
	const paint = createPaint(getTerminalColorMode());
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const state: State = {
		screen: "list",
		previous: "list",
		all: options.all,
		swarm: buildSwarm(Date.now(), options.all),
		expanded: new Set(),
		events: [],
		items: [],
	};
	state.selectedId = state.swarm.runs[0]?.meta.id;

	// ------------------------------------------------------------ screens

	let lastList: ListRender = { lines: [], lineOf: new Map() };
	let lastTrace: TraceRender = { lines: [], lineOf: new Map() };
	const bodyOf = (render: (width: number) => string[]): Component => ({ render, invalidate() {}, handleMouse: (event) => handleBodyMouse(event) });
	const listScroll = new ScrollView(bodyOf((width) => (lastList = renderList(state.swarm, state.selectedId, width, paint)).lines), {
		primary: true,
		scrollbar: "auto",
	});
	const traceScroll = new ScrollView(bodyOf((width) => (lastTrace = renderTrace(state.items, state.expanded, state.traceSelected, width, paint)).lines), {
		primary: true,
		scrollbar: "auto",
		follow: "end",
	});
	const eventsScroll = new ScrollView(bodyOf((width) => renderEvents(state.events, width, paint)), { primary: true, scrollbar: "auto", follow: "end" });
	const scrolls: Record<Screen, ScrollView> = { list: listScroll, trace: traceScroll, events: eventsScroll };

	const header: Component = { render: (width) => renderHeader(width), invalidate() {} };
	const footer: Component = { render: (width) => [renderFooter(width)], invalidate() {} };
	const frame = (scroll: ScrollView): VStack =>
		new VStack([
			{ component: header, basis: "auto", grow: 0, shrink: 0 },
			{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: footer, basis: "auto", grow: 0, shrink: 0 },
		]);
	const roots: Record<Screen, VStack> = { list: frame(listScroll), trace: frame(traceScroll), events: frame(eventsScroll) };

	function renderHeader(width: number): string[] {
		if (state.screen === "list") return [renderListHeader(state.swarm, width, paint)];
		if (state.screen === "events") return [truncateToWidth(`${paint.bold("powersa")}  ${paint.dim(`events · ${state.events.length}`)}`, width, "…", true)];
		const run = traceRun();
		return run ? renderTraceHeader(run, width, paint) : [paint.mute("no such run")];
	}

	function renderFooter(width: number): string {
		const hints: Array<[string, string]> =
			state.screen === "list"
				? [["↑↓", "move"], ["⏎", "trace"], ["a", state.all ? "recent" : "all"], ["Tab", "events"], ["q", "quit"]]
				: state.screen === "trace"
					? [["⏎", "expand"], ["↑↓", "move"], ["PgUp/PgDn", "scroll"], ["End", "latest"], ["Esc", "back"], ["q", "quit"]]
					: [["↑↓", "scroll"], ["Tab", "back"], ["q", "quit"]];
		const line = hints.map(([key, label]) => `${paint.text(key)} ${paint.dim(label)}`).join(paint.dim("   "));
		return truncateToWidth(line, width, "…", true);
	}

	// ------------------------------------------------------------ data

	const sessions = new Map<string, SessionCache>();

	function traceRun(): RunView | undefined {
		return state.swarm.runs.find((run) => run.meta.id === state.traceId);
	}

	/** Session entries read so far for `file`, extended with whatever pi appended since. */
	function sessionEntries(file: string): SessionEntry[] {
		let cache = sessions.get(file);
		const read = readSessionEntries(file, cache?.offset ?? 0);
		if (!cache || read.restarted) {
			cache = { offset: 0, entries: [] };
			sessions.set(file, cache);
		}
		cache.entries.push(...read.entries);
		cache.offset = read.offset;
		return cache.entries;
	}

	function traceItems(): TimelineItem[] {
		const run = traceRun();
		if (!run) return [];
		const id = run.meta.id;
		const file = run.state.sessionFile;
		let fromSession: TimelineItem[] = [];
		let toolCalls: number | undefined;
		if (file) ({ items: fromSession, toolCalls } = itemsFromSession(sessionEntries(file)));
		const log = readJsonLines<LogEntry>(path.join(runDir(id), "log.jsonl"));
		return buildTimeline([...fromSession, ...itemsFromLog(log, toolCalls === undefined ? undefined : { toolCalls })], readReport(id), run.state.updatedAt);
	}

	function poll(): void {
		state.swarm = buildSwarm(Date.now(), state.all);
		state.events = readTail<SwarmEvent>(eventsFile(), 64 * 1024).slice(-EVENT_TAIL);
		if (state.screen === "trace") state.items = traceItems();
		if (state.screen === "list" && !state.swarm.runs.some((run) => run.meta.id === state.selectedId)) state.selectedId = state.swarm.runs[0]?.meta.id;
		tui.requestRender();
	}

	// ------------------------------------------------------------ navigation

	function showScreen(screen: Screen): boolean {
		if (screen !== "events") state.previous = screen;
		state.screen = screen;
		if (screen === "trace") state.items = traceItems();
		tui.setLayoutRoot(roots[screen]);
		return true;
	}

	function showEvents(): boolean {
		return showScreen(state.screen === "events" ? state.previous : "events");
	}

	/** Keep `line` of a scroll view's content on screen; stops following the end, so the highlight stays put. */
	function ensureVisible(scroll: ScrollView, line: number): void {
		const height = scroll.viewportHeight;
		if (height <= 0) return;
		if (line < scroll.scrollTop) scroll.scrollTo(line, { disableFollow: true });
		else if (line >= scroll.scrollTop + height) scroll.scrollTo(line - height + 1, { disableFollow: true });
		else scroll.scrollTo(scroll.scrollTop, { disableFollow: true });
	}

	function moveList(delta: number): boolean {
		const runs = state.swarm.runs;
		if (runs.length === 0) return false;
		const index = runs.findIndex((run) => run.meta.id === state.selectedId);
		state.selectedId = runs[index < 0 ? 0 : clamp(index + delta, 0, runs.length - 1)]!.meta.id;
		const line = lastList.lineOf.get(state.selectedId);
		if (line !== undefined) ensureVisible(listScroll, line);
		return true;
	}

	function openTrace(): boolean {
		const run = state.swarm.runs.find((candidate) => candidate.meta.id === state.selectedId);
		if (!run) return false;
		state.traceId = run.meta.id;
		state.traceSelected = undefined;
		traceScroll.scrollToEnd();
		return showScreen("trace");
	}

	/** With nothing selected the view follows the end, so ↓ keeps the last item and ↑ steps back from it. */
	function moveTrace(delta: number): boolean {
		const count = state.items.length;
		if (count === 0) return false;
		state.traceSelected = clamp((state.traceSelected ?? count - 1) + delta, 0, count - 1);
		const line = lastTrace.lineOf.get(state.traceSelected);
		if (line !== undefined) ensureVisible(traceScroll, line);
		return true;
	}

	function toggleTrace(): boolean {
		const item = state.items[state.traceSelected ?? state.items.length - 1];
		if (!item?.body) return false;
		const key = itemKey(item);
		if (!state.expanded.delete(key)) state.expanded.add(key);
		return true;
	}

	function handleKey(data: string): boolean {
		const scroll = scrolls[state.screen];
		const page = Math.max(1, scroll.viewportHeight - 1);
		const scrollBy = (lines: number): boolean => (scroll.scrollBy(lines), true);
		switch (state.screen) {
			case "list":
				if (matchesKey(data, "up") || matchesKey(data, "k")) return moveList(-1);
				if (matchesKey(data, "down") || matchesKey(data, "j")) return moveList(1);
				if (matchesKey(data, "pageUp")) return moveList(-page);
				if (matchesKey(data, "pageDown")) return moveList(page);
				if (matchesKey(data, "home")) return moveList(-Infinity);
				if (matchesKey(data, "end")) return moveList(Infinity);
				if (matchesKey(data, "enter")) return openTrace();
				if (matchesKey(data, "a")) {
					state.all = !state.all;
					poll();
					tui.flash(state.all ? "showing all runs" : "showing active runs and the last 12h");
					return true;
				}
				return matchesKey(data, "tab") && showEvents();
			case "trace":
				if (matchesKey(data, "up") || matchesKey(data, "k")) return moveTrace(-1);
				if (matchesKey(data, "down") || matchesKey(data, "j")) return moveTrace(1);
				if (matchesKey(data, "enter") || matchesKey(data, "space")) return toggleTrace();
				if (matchesKey(data, "pageUp")) return scrollBy(-page);
				if (matchesKey(data, "pageDown")) return scrollBy(page);
				if (matchesKey(data, "home")) {
					state.traceSelected = undefined;
					scroll.scrollToStart();
					return true;
				}
				if (matchesKey(data, "end")) {
					state.traceSelected = undefined;
					scroll.scrollToEnd();
					return true;
				}
				if (matchesKey(data, "escape") || matchesKey(data, "backspace") || matchesKey(data, "left") || matchesKey(data, "h")) return showScreen("list");
				return matchesKey(data, "tab") && showEvents();
			case "events":
				if (matchesKey(data, "up") || matchesKey(data, "k")) return scrollBy(-1);
				if (matchesKey(data, "down") || matchesKey(data, "j")) return scrollBy(1);
				if (matchesKey(data, "pageUp")) return scrollBy(-page);
				if (matchesKey(data, "pageDown")) return scrollBy(page);
				if (matchesKey(data, "home")) {
					scroll.scrollToStart();
					return true;
				}
				if (matchesKey(data, "end")) {
					scroll.scrollToEnd();
					return true;
				}
				if (matchesKey(data, "escape") || matchesKey(data, "tab") || matchesKey(data, "backspace")) return showScreen(state.previous);
				return false;
		}
	}

	function handleBodyMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click") return undefined;
		const double = (event.clickCount ?? 0) >= 2;
		if (state.screen === "list") {
			const run = state.swarm.runs.find((candidate) => lastList.lineOf.get(candidate.meta.id) === event.y);
			if (!run) return undefined;
			state.selectedId = run.meta.id;
			if (double) openTrace();
		} else if (state.screen === "trace") {
			const index = [...lastTrace.lineOf].find(([, line]) => line === event.y)?.[0];
			if (index === undefined) return undefined;
			state.traceSelected = index;
			ensureVisible(traceScroll, event.y);
			if (double) toggleTrace();
		} else return undefined;
		tui.requestRender();
		return { handled: true };
	}

	// ------------------------------------------------------------ lifecycle

	let stopped = false;
	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		clearInterval(ticker);
		clearInterval(timer);
		tui.stop();
		if (demoHome) fs.rmSync(demoHome.home, { recursive: true, force: true });
	};
	const quit = (): void => {
		stop();
		process.exit(0);
	};
	process.on("exit", stop);
	process.on("SIGINT", quit);
	process.on("SIGTERM", quit);
	process.on("SIGHUP", quit);
	process.on("uncaughtException", (error) => {
		stop();
		console.error(error);
		process.exit(1);
	});
	tui.addInputListener((data) => {
		if (isKeyRelease(data)) return { consume: true };
		if (tui.hasOverlay()) return undefined;
		if (matchesKey(data, "ctrl+c") || matchesKey(data, "q")) {
			quit();
			return { consume: true };
		}
		const handled = handleKey(data);
		if (handled) tui.requestRender();
		return handled ? { consume: true } : undefined;
	});
	tui.setLayoutRoot(roots.list);
	tui.start();
	poll();
	timer = setInterval(poll, POLL_MS);
}

// ---------------------------------------------------------------- demo

const DEMO_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1214";
const DEMO_CWD = path.join(os.homedir(), "work", "app");

interface DemoStep {
	tool: string;
	args: Record<string, unknown>;
	/** Absent while the call is still running. */
	result?: string | undefined;
	isError?: boolean | undefined;
	thinking?: string | undefined;
}

let demoEntry = 0;

/** One assistant turn (thinking, tool call) and, unless it is still running, its result. */
function appendDemoStep(file: string, step: DemoStep, at: number): string {
	const entry = (message: Record<string, unknown>, time: number): string =>
		JSON.stringify({ type: "message", id: `e${++demoEntry}`, parentId: null, timestamp: new Date(time).toISOString(), message });
	const callId = `call_${demoEntry + 1}`;
	const lines = [
		entry(
			{
				role: "assistant",
				content: [...(step.thinking ? [{ type: "thinking", thinking: step.thinking }] : []), { type: "toolCall", id: callId, name: step.tool, arguments: step.args }],
				api: "openai-completions",
				provider: "openrouter",
				model: DEMO_MODEL,
				usage: { input: 5142, output: 170, totalTokens: 5312, cost: { total: 0.0031 } },
				stopReason: "toolUse",
				timestamp: at,
			},
			at,
		),
	];
	if (step.result !== undefined) {
		lines.push(entry({ role: "toolResult", toolCallId: callId, toolName: step.tool, content: [{ type: "text", text: step.result }], isError: step.isError === true, timestamp: at + 900 }, at + 900));
	}
	fs.appendFileSync(file, lines.join("\n") + "\n");
	return `${step.tool} ${String(Object.values(step.args)[0])}`;
}

function writeDemoSession(file: string, task: string, steps: DemoStep[], at: number): string[] {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id: randomBytes(8).toString("hex"), timestamp: new Date(at).toISOString(), cwd: DEMO_CWD }),
			JSON.stringify({ type: "message", id: `e${++demoEntry}`, parentId: null, timestamp: new Date(at).toISOString(), message: { role: "user", content: task, timestamp: at } }),
		].join("\n") + "\n",
	);
	const toolLines: string[] = [];
	let time = at;
	for (const step of steps) toolLines.push(appendDemoStep(file, step, (time += 20_000)));
	return toolLines;
}

function seedDemo(): { home: string; ticker: NodeJS.Timeout } {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "powersa-demo-"));
	process.env["POWERSA_HOME"] = home;
	const now = Date.now();
	const ago = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();
	const sessionFile = (id: string): string => path.join(process.env["POWERSA_HOME"]!, "sessions", `${id}.jsonl`);
	const appendJsonl = (file: string, rows: unknown[]): void => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
	};

	interface Spec {
		task: string;
		steps?: DemoStep[];
		/** Seconds after creation → log entry. */
		log?: Array<[number, string, string]>;
		state?: Partial<RunState>;
		report?: string;
		/** pid in owner.pid; the default means "no supervisor". */
		owner?: number;
		events?: SwarmEventKind[];
	}
	const make = (id: string, name: string, role: string, createdMinutesAgo: number, spec: Spec): string[] => {
		const createdAt = ago(createdMinutesAgo);
		const start = Date.parse(createdAt);
		createRun({ id, name, role, task: spec.task, cwd: DEMO_CWD, model: DEMO_MODEL, interactive: true, createdAt });
		const toolLines = spec.steps?.length ? writeDemoSession(sessionFile(id), spec.task, spec.steps, start + 20_000) : [];
		if (spec.log) appendJsonl(path.join(runDir(id), "log.jsonl"), spec.log.map(([seconds, kind, text]) => ({ at: new Date(start + seconds * 1000).toISOString(), kind, text })));
		if (spec.report) writeReport(id, spec.report);
		fs.writeFileSync(path.join(runDir(id), "state.json"), JSON.stringify({ status: "queued", updatedAt: createdAt, turns: 0, toolCalls: 0, sessionFile: toolLines.length ? sessionFile(id) : undefined, ...spec.state }, null, "\t"));
		if (spec.owner !== undefined) fs.writeFileSync(path.join(runDir(id), "owner.pid"), String(spec.owner));
		(spec.events ?? []).forEach((event, index) =>
			appendJsonl(eventsFile(), [{
				at: index === 0 ? createdAt : (spec.state?.updatedAt ?? createdAt),
				id,
				name,
				event,
				text: event === "started" ? spec.task : (spec.state?.question?.text ?? spec.state?.error),
			}]),
		);
		return toolLines;
	};

	const ALIVE = process.pid;
	const AUTH_TASK = "Refactor src/auth/session.ts to the new session API and keep the tests green.";
	const FLAKY_TASK = "Find out why test/powersa.test.ts 'slots are capped' fails intermittently.";
	const read = (file: string, result: string): DemoStep => ({ tool: "read", args: { path: file }, result, thinking: "Read before editing; the callers decide the shape." });

	make("d1a001", "auth-refactor", "worker", 72, {
		task: AUTH_TASK,
		steps: [
			read("src/auth/session.ts", "export class Session {\n  constructor(readonly token: string) {}\n  static async open(req: Request): Promise<Session> {\n    const token = req.headers.authorization?.slice(7);\n    if (!token) throw new AuthError('missing bearer token');\n    return new Session(token);\n  }\n}\n… (310 lines total)"),
			{ tool: "bash", args: { command: "rg -n 'Session\\.open' src" }, result: "src/routes/login.ts:41:  const session = await Session.open(req);\nsrc/routes/oauth.ts:18:  const session = await Session.open(req);\nsrc/cli/session.ts:9:    const session = await Session.open(req);\n" },
			{ tool: "edit", args: { path: "src/auth/session.ts" }, result: "Applied 1 edit." },
			{ tool: "ask_orchestrator", args: { question: "Keep the old API as a shim, or migrate the three callers now?" } },
		],
		log: [[20, "in", AUTH_TASK], [40, "tool", "read src/auth/session.ts"], [60, "tool", "bash rg -n 'Session\\.open' src"], [95, "note", "found 3 callers: routes/login.ts, routes/oauth.ts, cli/session.ts"], [130, "tool", "edit src/auth/session.ts"], [200, "tool", "ask_orchestrator Keep the old API as a shim, or migrate the three callers now?"], [201, "ask", "Keep the old API as a shim, or migrate the three callers now?"]],
		state: { status: "waiting", updatedAt: ago(3), turns: 14, toolCalls: 61, tokens: 1_184_000, cost: 0.0812, lastTool: "ask_orchestrator Keep the old API as a shim, or migrate the three callers now?", progress: "found 3 callers: routes/login.ts, routes/oauth.ts, cli/session.ts", question: { requestId: "ui-9", text: "Keep the old API as a shim, or migrate the three callers now?", askedAt: ago(3) } },
		owner: ALIVE,
		events: ["started", "asking"],
	});
	make("d1a002", "find-flaky-tests", "scout", 42, {
		task: FLAKY_TASK,
		steps: [
			{ tool: "bash", args: { command: "rg -n 'flaky' test" }, result: "rg: no matches (exit 1)", isError: true },
			read("test/powersa.test.ts", "test(\"slots are capped\", () => {\n  fs.mkdirSync(path.join(tmp, \"slots\"));\n  fs.writeFileSync(path.join(tmp, \"slots\", \"0\"), String(process.ppid));\n  expect(acquireSlot(2)).toBe(path.join(tmp, \"slots\", \"1\"));\n…"),
			{ tool: "bash", args: { command: "vitest run test/powersa.test.ts -t 'slots'" }, result: " ✓ test/powersa.test.ts (9 tests) 412ms\n\n Test Files  1 passed (1)\n      Tests  9 passed (9)", thinking: "It passed this time. The test uses process.ppid as a live pid — under vitest workers that might be a dead pid." },
		],
		log: [[20, "in", FLAKY_TASK], [40, "tool", "bash rg -n 'flaky' test"], [61, "tool", "read test/powersa.test.ts"], [102, "note", "3 suspects: slot lock race, timing, tmpdir"], [103, "tool", "bash vitest run test/powersa.test.ts -t 'slots'"]],
		state: { status: "running", updatedAt: ago(1), turns: 18, toolCalls: 18, tokens: 962_000, cost: 0.0648, lastTool: "bash vitest run test/powersa.test.ts -t 'slots'", progress: "3 suspects: slot lock race, timing, tmpdir" },
		owner: ALIVE,
		events: ["started"],
	});
	make("d1a003", "deps-audit", "scout", 10, {
		task: "Which crates have duplicate versions in Cargo.lock? List them with their dependents.",
		steps: [{ tool: "bash", args: { command: "cargo tree --duplicates" }, thinking: "cargo tree answers this directly; no need to parse the lockfile." }],
		log: [[20, "in", "Which crates have duplicate versions in Cargo.lock? List them with their dependents."], [40, "tool", "bash cargo tree --duplicates"]],
		state: { status: "running", updatedAt: ago(7), turns: 3, toolCalls: 9, tokens: 41_000, cost: 0.0021, lastTool: "bash cargo tree --duplicates" },
		owner: ALIVE,
		events: ["started"],
	});
	make("d1a004", "fix-lint", "worker", 4, { task: "Fix the three clippy warnings in bin/powersa.ts without changing behavior.", owner: ALIVE, events: ["started"] });
	make("d1a005", "docs-typo", "worker", 180, {
		task: "Fix the typos in README.md (search for 'recieve' and 'seperate').",
		steps: [{ tool: "bash", args: { command: "rg -n 'recieve|seperate' README.md" }, result: "README.md:88:  recieve\nREADME.md:201:  seperate" }, { tool: "edit", args: { path: "README.md" }, result: "Applied 2 edits." }],
		log: [[20, "in", "Fix the typos in README.md (search for 'recieve' and 'seperate')."], [40, "tool", "bash rg -n 'recieve|seperate' README.md"], [60, "tool", "edit README.md"]],
		state: { status: "done", updatedAt: ago(2), turns: 2, toolCalls: 2, tokens: 23_400, cost: 0.0019 },
		report: "Fixed both typos in README.md: `recieve` → `receive` (line 88) and `seperate` → `separate` (line 201).\n\nChanged files:\n- README.md — two spelling fixes, nothing else.\n\nVerified with `rg -n 'recieve|seperate' README.md`: no matches remain.",
		events: ["started", "done"],
	});
	make("d1a006", "migrate-config", "worker", 300, {
		task: "Migrate config/models.json to the v2 schema and update config/models.json.template.",
		steps: [read("config/models.json.template", "{\n  \"providers\": {\n    \"work\": { \"baseUrl\": \"https://llm.internal/v1\", \"models\": [\"deepseek-v4.1-flash\"] }\n  }\n}\n… (48 lines total)"), { tool: "edit", args: { path: "config/models.json.template" }, result: "Applied 1 edit." }],
		log: [[20, "in", "Migrate config/models.json to the v2 schema and update config/models.json.template."], [40, "tool", "read config/models.json.template"], [70, "tool", "edit config/models.json.template"], [100, "retry", "attempt 1/6: 429 rate limited"], [130, "retry", "attempt 2/6: 429 rate limited"], [400, "retry", "attempt 6/6: 429 rate limited"]],
		state: { status: "failed", updatedAt: ago(28), turns: 11, toolCalls: 27, tokens: 731_000, cost: 0.312, error: "429 rate limited" },
		events: ["started", "failed"],
	});
	make("d1a007", "legacy-cleanup", "worker", 120, {
		task: "Delete the unused legacy fallbacks in extensions/my-footer.ts.",
		steps: [read("extensions/my-footer.ts", "/**\n * Custom footer with directory, model, effort,\n… (195 lines total)")],
		log: [[20, "in", "Delete the unused legacy fallbacks in extensions/my-footer.ts."], [40, "tool", "read extensions/my-footer.ts"], [90, "note", "stop requested"]],
		state: { status: "stopped", updatedAt: ago(60), turns: 2, toolCalls: 5, tokens: 38_000, cost: 0.0024 },
		events: ["started", "stopped"],
	});
	make("d1a008", "perf-profile", "scout", 31, {
		task: "Profile the cold start of bin/powersa.ts and report where the time goes.",
		steps: [{ tool: "bash", args: { command: "node --cpu-prof bin/powersa.ts ls" } }],
		log: [[20, "in", "Profile the cold start of bin/powersa.ts and report where the time goes."], [40, "tool", "bash node --cpu-prof bin/powersa.ts ls"]],
		state: { status: "running", updatedAt: ago(12), turns: 4, toolCalls: 12, tokens: 88_000, cost: 0.0059, lastTool: "bash node --cpu-prof bin/powersa.ts ls" },
		owner: 999999999,
		events: ["started"],
	});

	// Keep one scout alive so the list has something moving, until it asks a question.
	const LIVE: DemoStep[] = [
		{ tool: "bash", args: { command: "ps -o pid,ppid,command -p $PPID" }, result: "  PID  PPID COMMAND\n 4242   1   node vitest" },
		{ tool: "bash", args: { command: "for i in 1 2 3 4 5; do vitest run test/powersa.test.ts -t slots || break; done" }, result: " ✓ slots are capped (5/5 passed)\n\n Repetition confirms it is timing, not the lock." },
		{ tool: "bash", args: { command: "rg -n 'ppid|process\\.pid' bin/powersa-runs.ts test/powersa.test.ts" }, result: "test/powersa.test.ts:142:  fs.writeFileSync(path.join(tmp, \"slots\", \"0\"), String(process.ppid));\n…" },
	];
	let tick = 0;
	const timer = setInterval(() => {
		const at = Date.now();
		const step = LIVE[tick % LIVE.length]!;
		const line = appendDemoStep(sessionFile("d1a002"), step, at);
		appendJsonl(path.join(runDir("d1a002"), "log.jsonl"), [{ at: new Date(at).toISOString(), kind: "tool", text: line }]);
		const state = readState("d1a002");
		const question = "The lock test depends on process.ppid being alive; should I make it spawn a helper process instead?";
		updateState("d1a002", { toolCalls: (state?.toolCalls ?? 0) + 1, lastTool: line, turns: (state?.turns ?? 0) + (tick % 2 === 1 ? 1 : 0) });
		if (++tick === 5) {
			updateState("d1a002", { status: "waiting", question: { requestId: "ui-27", text: question, askedAt: new Date(at).toISOString() } });
			appendJsonl(path.join(runDir("d1a002"), "log.jsonl"), [{ at: new Date(at).toISOString(), kind: "ask", text: question }]);
			appendJsonl(eventsFile(), [{ at: new Date(at).toISOString(), id: "d1a002", name: "find-flaky-tests", event: "asking", text: question }]);
			clearInterval(timer);
		}
	}, 1500);
	return { home, ticker: timer };
}
