/**
 * Custom footer with directory, model, effort,
 * context, 5h and 7d quota meters, and session cost on a single line.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const DIM = `${ESC}38;5;243m`;
const fg = (n: number) => `${ESC}38;5;${n}m`;

const DIR_COLOR = fg(111);
const MODEL_COLOR = fg(183);
const EFFORT_COLOR = fg(223);
const COST_COLOR = fg(180);

const QUOTA_CHANNEL = "powerpi:zai-usage:quota";
const QUOTA_QUERY_CHANNEL = "powerpi:zai-usage:query";

interface QuotaLimit {
	percentage: number;
	resetMs: number | null;
}

interface ZaiQuota {
	fiveHour: QuotaLimit | null;
	weekly: QuotaLimit | null;
	windowHours: number;
}

function levelColor(pct: number): string {
	if (pct >= 85) return fg(203);
	if (pct >= 60) return fg(215);
	return fg(114);
}

// Compact token string: 850, 34k, 1.2M (matches the bash script's rounding).
function fmtTokens(n: number): string {
	if (n >= 1_000_000) {
		return `${Math.floor(n / 1_000_000)}.${Math.floor((n % 1_000_000) / 100_000)}M`;
	}
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return `${n}`;
}

// Replace $HOME with ~, keep the last two components when deeper than ~/a/b.
function shortCwd(cwd: string, home: string | undefined): string {
	let short = cwd;
	if (home && cwd === home) short = "~";
	else if (home && cwd.startsWith(`${home}/`)) short = `~${cwd.slice(home.length)}`;
	const parts = short.split("/");
	if (parts.length > 3) {
		return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
	}
	return short;
}

let costCache: { sessionManager: unknown; key: string; cost: number } | undefined;

function sessionCost(ctx: ExtensionContext): number {
	const sm = ctx.sessionManager;
	const entries = sm.getEntries();
	const key = `${sm.getSessionId()}:${sm.getLeafId() ?? ""}:${entries.length}`;
	if (costCache && costCache.sessionManager === sm && costCache.key === key) return costCache.cost;

	let cost = 0;
	for (const entry of entries) {
		let usage: { cost?: { total?: number } } | undefined;
		if (entry.type === "message" && entry.message.role === "assistant") usage = entry.message.usage;
		else if (entry.type === "message" && entry.message.role === "toolResult") usage = entry.message.usage;
		else if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") {
			usage = entry.usage;
		}
		const total = usage?.cost?.total;
		if (typeof total === "number" && Number.isFinite(total)) cost += total;
	}
	costCache = { sessionManager: sm, key, cost };
	return cost;
}

function contextItem(ctx: ExtensionContext): string {
	const usage = ctx.getContextUsage();
	const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const tokens = usage?.tokens ?? null;
	const pct = usage?.percent ?? null;
	if (tokens === null || window <= 0 || pct === null) {
		return `${DIM}ctx --${RESET}`;
	}
	return `${DIM}ctx ${levelColor(pct)}${fmtTokens(tokens)}${DIM}/${fmtTokens(window)}${RESET}`;
}

// Seconds until reset as a compact string: 2d4h, 3h12m, 45m.
function untilReset(resetMs: number, now: number): string {
	const s = Math.max(0, Math.floor((resetMs - now) / 1000));
	const d = Math.floor(s / 86400);
	const h = Math.floor((s % 86400) / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (d > 0) return `${d}d${h}h`;
	if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
	return `${m}m`;
}

// A labeled meter: "label 42% 3h12m".
function meter(label: string, limit: QuotaLimit | null, now: number): string {
	if (!limit) return `${DIM}${label} --${RESET}`;
	const pct = Math.trunc(limit.percentage);
	const text = `${DIM}${label} ${levelColor(pct)}${pct}%${RESET}`;
	if (limit.resetMs === null) return text;
	return `${text} ${DIM}${untilReset(limit.resetMs, now)}${RESET}`;
}

function asLimit(value: unknown): QuotaLimit | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as { percentage?: unknown; resetMs?: unknown };
	if (typeof v.percentage !== "number" || !Number.isFinite(v.percentage)) return null;
	const resetMs = typeof v.resetMs === "number" && Number.isFinite(v.resetMs) ? v.resetMs : null;
	return { percentage: v.percentage, resetMs };
}

function normalizeQuota(data: unknown): ZaiQuota | null {
	if (typeof data !== "object" || data === null) return null;
	const d = data as { fiveHour?: unknown; weekly?: unknown; windowHours?: unknown };
	const windowHours = typeof d.windowHours === "number" && d.windowHours > 0 ? d.windowHours : 5;
	return { fiveHour: asLimit(d.fiveHour), weekly: asLimit(d.weekly), windowHours };
}

// OpenRouter-style names carry a redundant "Vendor: " label; keep the model part.
function shortModelName(name: string): string {
	const idx = name.indexOf(": ");
	return idx >= 0 ? name.slice(idx + 2) : name;
}

function renderLine(ctx: ExtensionContext, thinkingLevel: string, quota: ZaiQuota | null): string {
	const sep = ` ${DIM}│${RESET} `;
	const now = Date.now();

	const dir = shortCwd(ctx.sessionManager.getCwd(), process.env.HOME);
	const model = shortModelName(ctx.model?.name ?? ctx.model?.id ?? "?");

	let modelPart = `${MODEL_COLOR}${model}${RESET}`;
	if (thinkingLevel && thinkingLevel !== "off") {
		modelPart += ` ${EFFORT_COLOR}${thinkingLevel}${RESET}`;
	}

	const parts = [
		`${DIR_COLOR}${dir}${RESET}`,
		modelPart,
		contextItem(ctx),
	];
	if (quota) {
		parts.push(meter(`${quota.windowHours}h`, quota.fiveHour, now));
		parts.push(meter("7d", quota.weekly, now));
	}
	parts.push(`${COST_COLOR}$${sessionCost(ctx).toFixed(2)}${RESET}`);
	return parts.join(sep);
}

export default function (pi: ExtensionAPI) {
	let quota: ZaiQuota | null = null;
	let requestRender: (() => void) | undefined;

	pi.events.on(QUOTA_CHANNEL, (data) => {
		const next = normalizeQuota(data);
		if (!next) return;
		quota = next;
		requestRender?.();
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		ctx.ui.setFooter((tui) => {
			requestRender = () => tui.requestRender();
			const tick = setInterval(() => requestRender?.(), 30_000);
			tick.unref?.();

			return {
				invalidate() {},
				dispose() {
					clearInterval(tick);
					requestRender = undefined;
				},
				render(width: number): string[] {
					if (width <= 0) return [""];
					const line = renderLine(ctx, pi.getThinkingLevel(), quota);
					return [truncateToWidth(line, width, `${DIM}...${RESET}`)];
				},
			};
		});

		pi.events.emit(QUOTA_QUERY_CHANNEL, undefined);
	});
}
