/**
 * Message presentation tweaks for Pi's trace UI: transparent user messages
 * with a compact bold purple rail, one separator before an assistant message's
 * first tool row, consecutive tool rows and hidden thinking blocks collapsed
 * into one summary until expanded (with a live slab while running), and the
 * hidden-thinking label. Tool rows are rendered by pi-open-tui's compact tool
 * view (toolView.mode: "compact").
 */

import {
	AssistantMessageComponent,
	type ExtensionAPI,
	keyText,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, type Component, truncateToWidth } from "@earendil-works/pi-tui";

const SGR = /\x1b\[([0-9;:]*)m/g;

function removeBackground(line: string): string {
	const withoutBackground = line.replace(SGR, (_sequence, raw: string) => {
		const params = raw === "" ? ["0"] : raw.split(";");
		const kept: string[] = [];
		for (let index = 0; index < params.length; index++) {
			const param = params[index] ?? "";
			const value = Number(param.split(":", 1)[0]);
			if ((value >= 40 && value <= 49) || (value >= 100 && value <= 107)) continue;
			if (value === 48) {
				const mode = Number(params[index + 1]);
				index += mode === 2 ? 4 : mode === 5 ? 2 : 0;
				continue;
			}
			kept.push(param);
		}
		return kept.length > 0 ? `\x1b[${kept.join(";")}m` : "";
	});
	return withoutBackground.replace(/\s+(?=(?:\x1b\[[0-9;]*m)*$)/, "");
}

interface AssistantMessageInternals {
	hasToolCalls: boolean;
}

interface AssistantMessagePrototype {
	render(width: number): string[];
}

interface UserMessagePrototype {
	render(width: number): string[];
}

export function installMessageTweaks(getTheme: () => Theme | undefined = () => undefined): () => void {
	const assistantPrototype = AssistantMessageComponent.prototype as unknown as AssistantMessagePrototype;
	const userPrototype = UserMessageComponent.prototype as unknown as UserMessagePrototype;
	const originalAssistantRender = assistantPrototype.render;
	const originalUserRender = userPrototype.render;

	const patchedUserRender = function (this: UserMessageComponent, width: number): string[] {
		const rendered = originalUserRender.call(this, Math.max(1, width - 2)).map(removeBackground);
		const currentTheme = getTheme();
		const pipe = currentTheme
			? currentTheme.bold(currentTheme.fg("customMessageLabel", "┃"))
			: "\x1b[1m┃\x1b[22m";
		return rendered.map((line, index) => {
			if (index === 0 || index === rendered.length - 1) return line;
			const content = line.replace(/^((?:\x1b\[[0-?]*[ -/]*[@-~])*) /, "$1");
			return truncateToWidth(` ${pipe} ${content}`, width, "");
		});
	};
	const patchedAssistantRender = function (this: AssistantMessageComponent, width: number): string[] {
		const rendered = originalAssistantRender.call(this, width);
		const message = this as unknown as AssistantMessageInternals;
		if (message.hasToolCalls && rendered.length > 0 && rendered.at(-1) !== "") return [...rendered, ""];
		return rendered;
	};

	userPrototype.render = patchedUserRender;
	assistantPrototype.render = patchedAssistantRender;

	return () => {
		if (userPrototype.render === patchedUserRender) userPrototype.render = originalUserRender;
		if (assistantPrototype.render === patchedAssistantRender) assistantPrototype.render = originalAssistantRender;
	};
}

const TOOL_LABELS: Record<string, string> = {
	read: "Read",
	bash: "Bash",
	powershell: "PowerShell",
	edit: "Edit",
	write: "Write",
	grep: "Grep",
	find: "Find",
	ls: "LS",
	codemode: "Codemode",
	tool_search: "Tool Search",
};

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const LIVE_TICK_MS = 150;
const LIVE_SLAB_MAX_ROWS = 2;
const LIVE_SLAB_MAX_LINES = 6;
type StatusColor = "error" | "warning" | "dim";

export interface ToolRunRow {
	toolName: string;
	isPartial?: boolean;
	result?: { isError?: boolean };
}

interface ToolRow extends Component, ToolRunRow {
	toolCallId: string;
	expanded?: boolean;
	hideComponent?: boolean;
	outputPad?: number;
	ui?: { requestRender?: () => void };
}

interface LiveAggregateState {
	runningRows: readonly ToolRow[];
	elapsedMs?: number;
	nowMs: number;
}

export interface ToolRowGroupingOptions {
	now?: () => number;
}

type RunItem =
	| { kind: "tool"; row: ToolRow }
	| { kind: "thinking"; component: Component; count: number };

interface AssistantThinkingInternals {
	hideThinkingBlock?: unknown;
	isStreaming?: unknown;
	hasToolCalls?: unknown;
	hiddenThinkingLabel?: unknown;
	thinkingVisibilityOverrides?: unknown;
	lastMessage?: { content?: unknown; stopReason?: unknown };
}

interface ContainerPrototype {
	addChild(this: Container, component: Component): void;
}

interface ChildLinesEntry {
	kind: "lines";
	lines: readonly string[];
}

interface ContainerInternals {
	mouseLayout?: { width: number; children: { component: Component; height: number }[] };
	childLines?: {
		width: number;
		children: Component[];
		entries: ChildLinesEntry[];
		height: number;
		joinLines(): string[];
		anchorAt(row: number): unknown;
		rowOf(anchor: unknown): number | undefined;
	};
	render?(this: Container, width: number): string[];
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

function toolLabel(name: string): string {
	if (Object.hasOwn(TOOL_LABELS, name)) return TOOL_LABELS[name]!;
	const clean = name
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u001f\u007f]/g, "");
	return clean || "Tool";
}

export function summarizeToolRun(rows: readonly ToolRunRow[], thinkingBlocks = 0): string {
	const counts = new Map<string, number>();
	let running = 0;
	let failed = 0;
	for (const row of rows) {
		const label = toolLabel(row.toolName);
		counts.set(label, (counts.get(label) ?? 0) + 1);
		if (row.isPartial === true) running++;
		if (row.result?.isError === true) failed++;
	}
	const entries = [...counts.entries()];
	const only = entries.length === 1 ? entries[0] : undefined;
	const base = only
		? plural(rows.length, `${only[0]} call`)
		: `${plural(rows.length, "tool call")} · ${entries.map(([label, count]) => `${label} ×${count}`).join(" · ")}`;
	return base
		+ (thinkingBlocks > 0 ? ` · ${plural(thinkingBlocks, "thinking block")}` : "")
		+ (running > 0 ? ` · ${running} running` : "")
		+ (failed > 0 ? ` · ${failed} failed` : "");
}

function formatElapsed(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function liveSlabLines(
	runningRows: readonly ToolRow[],
	width: number,
	theme: Theme | undefined,
	color: StatusColor,
): string[] {
	const pad = " ".repeat(Math.max(0, runningRows[0]?.outputPad ?? 1));
	const rail = theme ? theme.fg(color, "▍") : "▍";
	const prefix = `${pad}  ${rail} `;
	const lines: string[] = [];
	let truncated = false;
	for (let rowIndex = 0; rowIndex < runningRows.length; rowIndex++) {
		if (rowIndex >= LIVE_SLAB_MAX_ROWS) {
			truncated = true;
			break;
		}
		const row = runningRows[rowIndex]!;
		const rendered = row.render(width);
		let start = 0;
		while (start < rendered.length && rendered[start] === "") start++;
		let end = rendered.length;
		while (end > start && rendered[end - 1] === "") end--;
		const rowPad = " ".repeat(Math.max(0, row.outputPad ?? 1));
		for (let lineIndex = start; lineIndex < end; lineIndex++) {
			if (lines.length >= LIVE_SLAB_MAX_LINES) {
				truncated = true;
				break;
			}
			let text = rendered[lineIndex]!;
			if (rowPad && text.startsWith(rowPad)) text = text.slice(rowPad.length);
			lines.push(truncateToWidth(prefix + text, Math.max(0, width), "…"));
		}
		if (truncated) break;
	}
	if (truncated) {
		const more = theme ? theme.fg("dim", "…") : "…";
		lines.push(truncateToWidth(prefix + more, Math.max(0, width), "…"));
	}
	return lines;
}

function aggregateRunLines(
	rows: readonly ToolRow[],
	thinkingBlocks: number,
	width: number,
	theme: Theme | undefined,
	live?: LiveAggregateState,
): string[] {
	const pad = " ".repeat(Math.max(0, rows[0]?.outputPad ?? 1));
	const summary = summarizeToolRun(rows, thinkingBlocks)
		+ (live?.elapsedMs === undefined ? "" : ` · ${formatElapsed(live.elapsedMs)}`);
	const status = rows.some((row) => row.result?.isError === true)
		? "error"
		: rows.some((row) => row.isPartial === true) ? "running" : "done";
	const color: StatusColor = status === "error" ? "error" : status === "running" ? "warning" : "dim";
	const key = keyText("app.tools.expand");
	const hint = key ? ` (${key} to expand)` : "";
	const running = live !== undefined && live.runningRows.length > 0;
	const icon = running
		? SPINNER_FRAMES[Math.floor(live.nowMs / LIVE_TICK_MS) % SPINNER_FRAMES.length]!
		: "●";
	let line: string;
	if (theme) {
		line = pad + theme.fg(color, icon) + " " + theme.fg(color, summary) + (hint ? theme.fg("muted", hint) : "");
	} else {
		line = `${pad}${icon} ${summary}${hint}`;
	}
	const lines = ["", truncateToWidth(line, Math.max(0, width), "…")];
	if (running) lines.push(...liveSlabLines(live.runningRows, width, theme, color));
	return lines;
}

function isToolRow(component: Component): component is ToolRow {
	const candidate = component as Partial<ToolRow>;
	return typeof candidate.toolName === "string"
		&& typeof candidate.toolCallId === "string"
		&& typeof candidate.render === "function";
}

/** Number of hidden thinking runs in an assistant message attached to tool calls, else 0. */
function hiddenThinkingRuns(component: Component): number {
	const candidate = component as unknown as AssistantThinkingInternals;
	if (candidate.hideThinkingBlock !== true || candidate.isStreaming === true || candidate.hasToolCalls !== true) return 0;
	if (typeof candidate.hiddenThinkingLabel === "string" && candidate.hiddenThinkingLabel.trim() === "") return 0;
	const overrides = candidate.thinkingVisibilityOverrides;
	if (overrides instanceof Map) {
		for (const hidden of overrides.values()) if (hidden === false) return 0;
	}
	const stopReason = candidate.lastMessage?.stopReason;
	if (stopReason === "error" || stopReason === "aborted" || stopReason === "length") return 0;
	const content = candidate.lastMessage?.content;
	if (!Array.isArray(content)) return 0;
	let runs = 0;
	let inRun = false;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const { type, text, thinking } = block as { type?: unknown; text?: unknown; thinking?: unknown };
		if (type === "thinking") {
			if (typeof thinking === "string" && thinking.trim()) {
				if (!inRun) runs++;
				inRun = true;
			}
		} else if (type === "text") {
			if (typeof text === "string" && text.trim()) return 0;
			inRun = false;
		} else if (type !== "toolCall") {
			return 0;
		} else {
			inRun = false;
		}
	}
	return runs;
}

export function installToolRowGrouping(
	getTheme: () => Theme | undefined = () => undefined,
	options: ToolRowGroupingOptions = {},
): () => void {
	const prototype = Container.prototype as unknown as ContainerPrototype;
	const originalAddChild = prototype.addChild;
	const patchedContainers = new Set<Container>();
	const startedAt = new WeakMap<ToolRow, number>();
	const liveContainers = new Set<Container>();
	const now = options.now ?? (() => Date.now());
	let activeUi: { requestRender?: () => void } | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;

	const updateTicker = (live: boolean) => {
		if (live && !options.now && activeUi && !ticker) {
			ticker = setInterval(() => activeUi?.requestRender?.(), LIVE_TICK_MS);
			ticker.unref?.();
		} else if (!live && ticker) {
			clearInterval(ticker);
			ticker = undefined;
		}
	};

	const patchContainer = (container: Container) => {
		if (patchedContainers.has(container)) return;
		patchedContainers.add(container);
		const originalRender = container.render.bind(container);

		container.render = function (width: number): readonly string[] {
			const children = this.children;
			let toolRows = 0;
			let thinkingRows = 0;
			for (const child of children) {
				if (isToolRow(child)) {
					if (child.hideComponent !== true) toolRows++;
				} else {
					thinkingRows += hiddenThinkingRuns(child);
				}
				if (toolRows >= 2 || (toolRows >= 1 && thinkingRows >= 1)) break;
			}
			if (toolRows < 2 && (toolRows < 1 || thinkingRows < 1)) {
				liveContainers.delete(this);
				updateTicker(liveContainers.size > 0);
				return originalRender(width);
			}

			const lines: string[] = [];
			const mouseChildren: { component: Component; height: number }[] = [];
			const layoutChildren: Component[] = [];
			const entries: ChildLinesEntry[] = [];
			let live = false;
			const addEntry = (component: Component, componentLines: readonly string[]) => {
				mouseChildren.push({ component, height: componentLines.length });
				layoutChildren.push(component);
				entries.push({ kind: "lines", lines: componentLines });
				for (const line of componentLines) lines.push(line);
			};
			let run: RunItem[] = [];
			const flushRun = () => {
				if (run.length === 0) return;
				const toolRows = run.flatMap((item) => (item.kind === "tool" ? [item.row] : []));
				const thinkingBlocks = run.reduce((sum, item) => sum + (item.kind === "thinking" ? item.count : 0), 0);
				const expanded = toolRows.some((row) => row.expanded === true);
				const collapse = !expanded
					&& (toolRows.length >= 2 || (toolRows.length >= 1 && thinkingBlocks >= 1));
				if (!collapse) {
					for (const item of run) {
						const component = item.kind === "tool" ? item.row : item.component;
						addEntry(component, component.render(width));
					}
				} else {
					const runningRows = toolRows.filter((row) => row.isPartial === true);
					let liveState: LiveAggregateState | undefined;
					if (runningRows.length > 0) {
						live = true;
						const nowMs = now();
						for (const row of runningRows) {
							if (row.ui?.requestRender) activeUi = row.ui;
							if (!startedAt.has(row)) startedAt.set(row, nowMs);
						}
						let earliest: number | undefined;
						for (const row of toolRows) {
							const started = startedAt.get(row);
							if (started !== undefined && (earliest === undefined || started < earliest)) earliest = started;
						}
						liveState = {
							runningRows,
							elapsedMs: Math.max(0, nowMs - (earliest ?? nowMs)),
							nowMs,
						};
					}
					const groupLines = aggregateRunLines(toolRows, thinkingBlocks, width, getTheme(), liveState);
					const anchor = toolRows[0]!;
					for (const item of run) {
						const component = item.kind === "tool" ? item.row : item.component;
						addEntry(component, component === anchor ? groupLines : []);
					}
				}
				run = [];
			};

			for (const child of children) {
				if (isToolRow(child)) {
					if (child.hideComponent === true) addEntry(child, []);
					else run.push({ kind: "tool", row: child });
					continue;
				}
				const thinking = hiddenThinkingRuns(child);
				if (thinking > 0) {
					run.push({ kind: "thinking", component: child, count: thinking });
					continue;
				}
				const childLines = child.render(width);
				if (childLines.length === 0) {
					addEntry(child, []);
					continue;
				}
				flushRun();
				addEntry(child, childLines);
			}
			flushRun();

			if (live) liveContainers.add(this);
			else liveContainers.delete(this);
			updateTicker(liveContainers.size > 0);

			const internals = this as unknown as ContainerInternals;
			internals.mouseLayout = { width, children: mouseChildren };
			// Pi 1.12 routes Container mouse hit-testing and scroll anchors through ChildLines.
			internals.childLines = {
				width,
				children: layoutChildren,
				entries,
				height: lines.length,
				joinLines: () => lines,
				anchorAt: () => undefined,
				rowOf: () => undefined,
			};
			return lines;
		};
	};

	const patchedAddChild = function (this: Container, component: Component): void {
		originalAddChild.call(this, component);
		if (isToolRow(component)) patchContainer(this);
	};

	prototype.addChild = patchedAddChild;
	return () => {
		if (ticker) {
			clearInterval(ticker);
			ticker = undefined;
		}
		liveContainers.clear();
		if (prototype.addChild === patchedAddChild) prototype.addChild = originalAddChild;
		for (const container of patchedContainers) {
			const internals = container as unknown as ContainerInternals;
			delete internals.render;
			delete internals.mouseLayout;
			delete internals.childLines;
		}
		patchedContainers.clear();
	};
}

export default function compactTools(pi: ExtensionAPI) {
	let activeTheme: Theme | undefined;
	const restoreMessages = installMessageTweaks(() => activeTheme);
	const restoreToolGrouping = installToolRowGrouping(() => activeTheme);
	pi.on("session_start", (_event, ctx) => {
		activeTheme = ctx.ui.theme;
		ctx.ui.setHiddenThinkingLabel("бр бр бр...");
	});
	pi.on("session_shutdown", () => {
		restoreMessages();
		restoreToolGrouping();
	});
}
