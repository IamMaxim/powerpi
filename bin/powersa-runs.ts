/**
 * On-disk state for powersa runs, shared by the CLI and the per-run
 * supervisor. Everything lives under $POWERSA_HOME (default ~/.pi/powersa):
 *
 *   runs/<id>/meta.json    immutable spawn parameters
 *   runs/<id>/state.json   live status; written by the run's supervisor, and
 *                          by the CLI only while no supervisor owns the run
 *   runs/<id>/inbox/       one JSON file per message from the orchestrator
 *   runs/<id>/owner.pid    lock held by the supervisor that drives the run
 *   runs/<id>/log.jsonl    compact trace: tool calls, notes, questions
 *   runs/<id>/report.md    the agent's latest final message
 *   slots/<n>              concurrency slots, one lock file per running pi
 *   events.jsonl           lifecycle events of all runs, for `events --follow`
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type RunStatus = "queued" | "running" | "waiting" | "done" | "failed" | "stopped";

/** Statuses in which the run is still working without needing the orchestrator. */
export const BUSY: ReadonlySet<RunStatus> = new Set<RunStatus>(["queued", "running"]);

export interface RunMeta {
	id: string;
	name: string;
	role: string;
	task: string;
	cwd: string;
	model: string;
	/** False for one-shot runs: nobody is around to answer ask_orchestrator. */
	interactive: boolean;
	createdAt: string;
}

export interface RunState {
	status: RunStatus;
	updatedAt: string;
	turns: number;
	toolCalls: number;
	lastTool?: string | undefined;
	progress?: string | undefined;
	question?: { requestId: string; text: string; askedAt: string } | undefined;
	tokens?: number | undefined;
	cost?: number | undefined;
	sessionFile?: string | undefined;
	error?: string | undefined;
}

export type InboxKind = "send" | "steer" | "reply" | "stop";

export interface InboxMessage {
	kind: InboxKind;
	text?: string | undefined;
	at: string;
}

export type SwarmEventKind = "started" | "asking" | "done" | "failed" | "stopped";

export interface SwarmEvent {
	at: string;
	id: string;
	name: string;
	event: SwarmEventKind;
	text?: string | undefined;
}

export interface LogEntry {
	at: string;
	kind: string;
	text: string;
}

export function home(): string {
	return process.env["POWERSA_HOME"] || path.join(os.homedir(), ".pi", "powersa");
}
export const runsDir = (): string => path.join(home(), "runs");
export const runDir = (id: string): string => path.join(runsDir(), id);
export const sessionDir = (): string => path.join(home(), "sessions");
export const eventsFile = (): string => path.join(home(), "events.jsonl");
const slotsDir = (): string => path.join(home(), "slots");
const inboxDir = (id: string): string => path.join(runDir(id), "inbox");

/** prompts/roles in this repo; realpath because bin/powersa is a symlink. */
export function rolesDir(): string {
	return path.join(path.dirname(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)))), "prompts", "roles");
}

export function listRoles(): string[] {
	try {
		return fs
			.readdirSync(rolesDir())
			.filter((name) => name.endsWith(".md"))
			.map((name) => name.slice(0, -3));
	} catch {
		return [];
	}
}

export const now = (): string => new Date().toISOString();

export function newId(): string {
	return randomBytes(3).toString("hex");
}

function writeJsonAtomic(file: string, value: unknown): void {
	const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, "\t") + "\n");
	fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function createRun(meta: RunMeta): void {
	fs.mkdirSync(inboxDir(meta.id), { recursive: true });
	writeJsonAtomic(path.join(runDir(meta.id), "meta.json"), meta);
	writeJsonAtomic(path.join(runDir(meta.id), "state.json"), {
		status: "queued",
		updatedAt: now(),
		turns: 0,
		toolCalls: 0,
	} satisfies RunState);
}

export function readMeta(id: string): RunMeta | undefined {
	return readJson<RunMeta>(path.join(runDir(id), "meta.json"));
}

export function readState(id: string): RunState | undefined {
	return readJson<RunState>(path.join(runDir(id), "state.json"));
}

export function updateState(id: string, patch: Partial<RunState>): RunState {
	const current = readState(id) ?? { status: "queued", updatedAt: now(), turns: 0, toolCalls: 0 };
	const next: RunState = { ...current, ...patch, updatedAt: now() };
	writeJsonAtomic(path.join(runDir(id), "state.json"), next);
	return next;
}

export interface Run {
	meta: RunMeta;
	state: RunState;
}

export function listRuns(): Run[] {
	let ids: string[];
	try {
		ids = fs.readdirSync(runsDir());
	} catch {
		return [];
	}
	const runs: Run[] = [];
	for (const id of ids) {
		const meta = readMeta(id);
		const state = readState(id);
		if (meta && state) runs.push({ meta, state });
	}
	return runs.sort((a, b) => a.meta.createdAt.localeCompare(b.meta.createdAt));
}

/** Resolve an exact id, an exact name (latest wins), or a unique id prefix. */
export function resolveRef(ref: string, runs: Run[] = listRuns()): Run {
	const byId = runs.find((run) => run.meta.id === ref);
	if (byId) return byId;
	const byName = runs.filter((run) => run.meta.name === ref);
	if (byName.length > 0) return byName[byName.length - 1]!;
	const byPrefix = runs.filter((run) => run.meta.id.startsWith(ref));
	if (byPrefix.length === 1) return byPrefix[0]!;
	if (byPrefix.length > 1) throw new Error(`"${ref}" matches several runs: ${byPrefix.map((r) => r.meta.id).join(", ")}`);
	throw new Error(`no run matches "${ref}"`);
}

// ---------------------------------------------------------------- inbox

export function postInbox(id: string, message: Omit<InboxMessage, "at">): void {
	const stamp = `${Date.now().toString().padStart(15, "0")}-${process.hrtime.bigint()}-${randomBytes(2).toString("hex")}`;
	const tmp = path.join(runDir(id), `.inbox-${stamp}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify({ ...message, at: now() }));
	fs.renameSync(tmp, path.join(inboxDir(id), `${stamp}.json`));
}

function inboxFiles(id: string): string[] {
	try {
		return fs
			.readdirSync(inboxDir(id))
			.filter((name) => name.endsWith(".json"))
			.sort();
	} catch {
		return [];
	}
}

/** Read and remove all pending inbox messages, oldest first. */
export function takeInbox(id: string): InboxMessage[] {
	const messages: InboxMessage[] = [];
	for (const name of inboxFiles(id)) {
		const file = path.join(inboxDir(id), name);
		const message = readJson<InboxMessage>(file);
		fs.rmSync(file, { force: true });
		if (message) messages.push(message);
	}
	return messages;
}

/** True when the inbox holds work that needs a live agent (not just stray replies or stops). */
export function inboxHasWork(id: string): boolean {
	return inboxFiles(id).some((name) => {
		const kind = readJson<InboxMessage>(path.join(inboxDir(id), name))?.kind;
		return kind === "send" || kind === "steer";
	});
}

// ---------------------------------------------------------------- locks

export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function lockHolder(file: string): number | undefined {
	try {
		const pid = Number(fs.readFileSync(file, "utf8").trim());
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Take a pid lock file. A lock whose holder is dead is stale and gets
 * replaced. Two processes that find the same stale lock at the same moment
 * can both win; that needs a crash plus a tight race, so it is tolerated.
 */
export function tryLock(file: string): boolean {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			fs.writeFileSync(file, String(process.pid), { flag: "wx" });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const holder = lockHolder(file);
		if (holder === undefined) {
			// Mid-write by another process, or debris from a crash during the write.
			const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
			if (age < 5000) return false;
		} else if (holder === process.pid || pidAlive(holder)) {
			return false;
		}
		fs.rmSync(file, { force: true });
	}
	return false;
}

export function unlock(file: string): void {
	if (lockHolder(file) === process.pid) fs.rmSync(file, { force: true });
}

const ownerFile = (id: string): string => path.join(runDir(id), "owner.pid");
export const acquireOwner = (id: string): boolean => tryLock(ownerFile(id));
export const releaseOwner = (id: string): void => unlock(ownerFile(id));
export function ownerAlive(id: string): boolean {
	const holder = lockHolder(ownerFile(id));
	return holder !== undefined && pidAlive(holder);
}

export function maxConcurrent(): number {
	const value = Number(process.env["POWERSA_MAX"]);
	return Number.isInteger(value) && value > 0 ? value : 32;
}

/** Take a free concurrency slot, or return undefined when all are busy. */
export function acquireSlot(max = maxConcurrent()): string | undefined {
	fs.mkdirSync(slotsDir(), { recursive: true });
	for (let n = 0; n < max; n++) {
		const file = path.join(slotsDir(), String(n));
		if (tryLock(file)) return file;
	}
	return undefined;
}

// ---------------------------------------------------------------- logs

export function appendEvent(event: Omit<SwarmEvent, "at">): void {
	fs.mkdirSync(home(), { recursive: true });
	fs.appendFileSync(eventsFile(), JSON.stringify({ at: now(), ...event }) + "\n");
}

export function appendLog(id: string, kind: string, text: string): void {
	fs.appendFileSync(path.join(runDir(id), "log.jsonl"), JSON.stringify({ at: now(), kind, text }) + "\n");
}

export function writeReport(id: string, text: string): void {
	fs.writeFileSync(path.join(runDir(id), "report.md"), text.endsWith("\n") ? text : text + "\n");
}

export function readReport(id: string): string | undefined {
	try {
		return fs.readFileSync(path.join(runDir(id), "report.md"), "utf8");
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------- formatting

export function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

export function label(meta: Pick<RunMeta, "id" | "name">): string {
	return meta.name.includes(meta.id) ? meta.name : `${meta.name} (${meta.id})`;
}

const clock = (iso: string): string => new Date(iso).toTimeString().slice(0, 8);

export function formatEvent(event: SwarmEvent): string {
	const text = event.text ? ` — ${oneLine(event.text, 240)}` : "";
	return `${clock(event.at)} ${event.event.padEnd(7)} ${label(event)}${text}`;
}

export function formatLogEntry(entry: LogEntry): string {
	return `${clock(entry.at)} ${entry.kind.padEnd(6)} ${entry.text}`;
}

export function formatAge(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** What `ls` shows in the last column: the most useful single fact about the run. */
export function runNote(state: RunState): string {
	if (state.question) return `asks: ${state.question.text}`;
	if (state.error) return `error: ${state.error}`;
	if (state.progress) return state.progress;
	return state.lastTool ?? "";
}

export function formatTable(runs: Run[], nowMs = Date.now()): string {
	const header = ["ID", "NAME", "ROLE", "STATUS", "AGE", "TURNS", "TOOLS", "COST", "NOTE"];
	const rows = runs.map(({ meta, state }) => [
		meta.id,
		meta.name,
		meta.role,
		state.status,
		formatAge(nowMs - Date.parse(meta.createdAt)),
		String(state.turns),
		String(state.toolCalls),
		state.cost === undefined ? "-" : `$${state.cost.toFixed(4)}`,
		oneLine(runNote(state), 80),
	]);
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
	return [header, ...rows]
		.map((row) =>
			row
				.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}
