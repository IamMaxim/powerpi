#!/usr/bin/env node
/**
 * powersa — pi subagents for delegation from a frontier orchestrator (Claude
 * Code). Each run is a `pi --mode rpc` process driven by a detached supervisor
 * (bin/powersa-supervisor.ts), so the orchestrator can spawn a swarm, watch
 * it, steer or answer individual agents, and collect their reports. State
 * lives under ~/.pi/powersa (see bin/powersa-runs.ts); pi sessions are saved
 * under ~/.pi/powersa/sessions for post-mortem and for resuming follow-ups.
 *
 * `powersa <role> "<task>"` keeps the original one-shot behaviour: progress on
 * stderr, the agent's final message on stdout, non-zero exit on failure.
 *
 * Model: always `openrouter/deepseek/deepseek-v4.1-flash-1214`. Setting
 * $POWERSA_MODEL ("provider/model-id") overrides it, but is never required.
 * Concurrency: at most $POWERSA_MAX (default 6) pi processes run at once;
 * further runs wait in the "queued" state.
 *
 * `powersa monitor` is the human's window on the same files (read-only TUI,
 * bin/powersa-monitor.ts); everything else here speaks to the orchestrator.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
	BUSY,
	type LogEntry,
	type Run,
	type RunState,
	type SwarmEvent,
	createRun,
	eventsFile,
	formatEvent,
	formatLogEntry,
	formatTable,
	home,
	label,
	listRoles,
	listRuns,
	newId,
	now,
	oneLine,
	ownerAlive,
	postInbox,
	readReport,
	readState,
	resolveRef,
	rolesDir,
	runDir,
	runNote,
	updateState,
} from "./powersa-runs.ts";
import { supervise } from "./powersa-supervisor.ts";

const SELF = fs.realpathSync(fileURLToPath(import.meta.url));
const DEFAULT_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1214";
const RECENT_MS = 12 * 3600 * 1000;

const USAGE = `usage:
  powersa <role> "<task>" [--cwd <dir>]       one-shot: run, show progress on stderr, print the report
  powersa spawn <role> "<task>" [--cwd <dir>] [--name <name>]
                                              start an agent in the background and print its id
  powersa ls [--all]                          list runs (default: active or touched in the last 12h)
  powersa monitor [--all] [--demo]            full-screen live view of all runs, read-only; --demo shows sample runs
  powersa send <run> "<text>" [--now]         follow-up after the current task; --now steers mid-run.
                                              A finished run resumes its session.
  powersa reply <run> "<answer>"              answer the question a waiting agent asked
  powersa stop <run>... | --all               abort runs
  powersa result <run>                        print the run's latest report
  powersa log <run> [-f]                      compact trace of tool calls, notes, questions
  powersa events [-f] [-n <count>]            lifecycle events of all runs (started/asking/done/failed/stopped)
  powersa wait <run>... [--any] [--timeout <seconds>]
                                              block until the runs finish or ask a question

<run> is an id, a name, or a unique id prefix.`;

function fail(message: string): never {
	process.stderr.write(`powersa: ${message}\n`);
	process.exit(1);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- arguments

interface Args {
	positional: string[];
	options: Map<string, string>;
	flags: Set<string>;
}

const VALUE_OPTIONS = new Set(["--cwd", "--name", "-n", "--timeout"]);
const FLAG_ALIASES: Record<string, string> = { "-f": "--follow", "-h": "--help" };
const KNOWN_FLAGS = new Set(["--now", "--all", "--follow", "--any", "--help", "--demo"]);

function parseArgs(argv: string[]): Args {
	const args: Args = { positional: [], options: new Map(), flags: new Set() };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (VALUE_OPTIONS.has(arg)) {
			const value = argv[++i];
			if (value === undefined) fail(`${arg} requires a value`);
			args.options.set(arg, value);
		} else if (KNOWN_FLAGS.has(FLAG_ALIASES[arg] ?? arg)) {
			args.flags.add(FLAG_ALIASES[arg] ?? arg);
		} else if (arg.startsWith("-") && arg.length > 1 && !arg.includes(" ")) {
			fail(`unknown option ${arg}\n${USAGE}`);
		} else {
			args.positional.push(arg);
		}
	}
	return args;
}

function resolveRun(ref: string | undefined): Run {
	if (!ref) fail(`missing <run>\n${USAGE}`);
	try {
		return resolveRef(ref);
	} catch (error) {
		fail((error as Error).message);
	}
}

/** A run that claims to be active but whose supervisor is gone (crash, kill -9, reboot). */
function isLost(run: Run): boolean {
	return (BUSY.has(run.state.status) || run.state.status === "waiting") && !ownerAlive(run.meta.id);
}

// ---------------------------------------------------------------- supervisor

async function startSupervisor(id: string): Promise<void> {
	const out = fs.openSync(path.join(runDir(id), "supervisor.log"), "a");
	const child = spawn(process.execPath, [...process.execArgv, SELF, "__supervise", id], {
		detached: true,
		stdio: ["ignore", out, out],
		cwd: home(),
	});
	let exited = false;
	child.on("exit", () => (exited = true));
	child.unref();
	fs.closeSync(out);
	// Return only once the supervisor owns the run, so `ls`/`wait` never see a
	// fresh run as lost.
	for (let waited = 0; waited < 10_000 && !exited && !ownerAlive(id); waited += 50) await sleep(50);
}

async function createAndStart(role: string, task: string, args: Args, interactive: boolean): Promise<Run> {
	if (!listRoles().includes(role)) fail(`unknown role "${role}" (available: ${listRoles().join(", ")})`);
	if (!task) fail(`missing task\n${USAGE}`);
	const cwd = path.resolve(args.options.get("--cwd") ?? process.cwd());
	if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) fail(`not a directory: ${cwd}`);
	const id = newId();
	const meta = {
		id,
		name: args.options.get("--name") ?? `${role}-${id}`,
		role,
		task,
		cwd,
		model: process.env["POWERSA_MODEL"] || DEFAULT_MODEL,
		interactive,
		createdAt: now(),
	};
	createRun(meta);
	await startSupervisor(id);
	return { meta, state: readState(id)! };
}

// ---------------------------------------------------------------- tailing

/** Poll a JSONL file from `offset`, calling onLine per complete line, until `stop()` is true. */
async function follow(file: string, offset: number, onLine: (line: string) => void, stop: () => boolean): Promise<void> {
	let buffer = "";
	for (;;) {
		const done = stop();
		const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
		if (size > offset) {
			const fd = fs.openSync(file, "r");
			const chunk = Buffer.alloc(size - offset);
			fs.readSync(fd, chunk, 0, chunk.length, offset);
			fs.closeSync(fd);
			offset = size;
			buffer += chunk.toString("utf8");
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) onLine(line);
		}
		if (done) return;
		await sleep(300);
	}
}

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

const finished = (state: RunState | undefined): boolean => !state || !BUSY.has(state.status);

// ---------------------------------------------------------------- commands

async function oneShot(role: string, task: string, args: Args): Promise<void> {
	const run = await createAndStart(role, task, args, false);
	const id = run.meta.id;
	process.on("SIGINT", () => {
		postInbox(id, { kind: "stop" });
		process.stderr.write("\npowersa: stopping\n");
		process.exit(130);
	});
	let sessionShown = false;
	await follow(
		path.join(runDir(id), "log.jsonl"),
		0,
		(line) => {
			const entry = JSON.parse(line) as LogEntry;
			if (entry.kind === "tool") process.stderr.write(`· ${entry.text}\n`);
			else if (entry.kind === "retry" || entry.kind === "error") process.stderr.write(`! ${entry.text}\n`);
		},
		() => {
			const state = readState(id);
			if (!sessionShown && state?.sessionFile) {
				process.stderr.write(`session: ${state.sessionFile}\n`);
				sessionShown = true;
			}
			return finished(state) || isLost({ meta: run.meta, state: state! });
		},
	);
	const state = readState(id);
	if (state?.status !== "done") fail(`agent ${state?.status ?? "vanished"}: ${state?.error ?? `see ${runDir(id)}`}`);
	process.stdout.write(readReport(id) ?? "");
}

async function cmdSpawn(args: Args): Promise<void> {
	const [role, ...taskParts] = args.positional;
	if (!role) fail(`missing <role>\n${USAGE}`);
	const run = await createAndStart(role, taskParts.join(" ").trim(), args, true);
	process.stdout.write(`${run.meta.id}  ${run.meta.name}\n`);
}

function cmdLs(args: Args): void {
	const cutoff = Date.now() - RECENT_MS;
	const runs = listRuns()
		.filter((run) => args.flags.has("--all") || !finished(run.state) || Date.parse(run.state.updatedAt) > cutoff)
		.map((run) => (isLost(run) ? { ...run, state: { ...run.state, status: "lost" as RunState["status"] } } : run));
	process.stdout.write(runs.length ? formatTable(runs) + "\n" : "no runs\n");
}

async function cmdSend(args: Args): Promise<void> {
	const [ref, ...textParts] = args.positional;
	const run = resolveRun(ref);
	const text = textParts.join(" ").trim();
	if (!text) fail("missing message text");
	postInbox(run.meta.id, { kind: args.flags.has("--now") ? "steer" : "send", text });
	if (ownerAlive(run.meta.id)) {
		process.stdout.write(`sent to ${label(run.meta)} (${run.state.status})\n`);
		return;
	}
	updateState(run.meta.id, { status: "queued", error: undefined });
	await startSupervisor(run.meta.id);
	process.stdout.write(`resuming ${label(run.meta)}\n`);
}

async function cmdReply(args: Args): Promise<void> {
	const [ref, ...textParts] = args.positional;
	const run = resolveRun(ref);
	const text = textParts.join(" ").trim();
	if (!text) fail("missing answer text");
	const question = run.state.question;
	if (run.state.status !== "waiting" || !question) fail(`${label(run.meta)} is not waiting for an answer (${run.state.status})`);
	if (!ownerAlive(run.meta.id)) fail(`${label(run.meta)} lost its supervisor; use \`powersa send\` to resume it`);
	postInbox(run.meta.id, { kind: "reply", text });
	// Return once the supervisor has delivered the answer, so a `wait` right
	// after this does not see the stale "waiting" status and return at once.
	for (let waited = 0; waited < 5000; waited += 100) {
		if (readState(run.meta.id)?.question?.requestId !== question.requestId) break;
		await sleep(100);
	}
	process.stdout.write(`answered ${label(run.meta)}\n`);
}

function cmdStop(args: Args): void {
	const runs = args.flags.has("--all")
		? listRuns().filter((run) => ownerAlive(run.meta.id))
		: args.positional.map((ref) => resolveRun(ref));
	if (runs.length === 0) fail(args.flags.has("--all") ? "no running runs" : `missing <run>\n${USAGE}`);
	for (const run of runs) {
		if (ownerAlive(run.meta.id)) {
			postInbox(run.meta.id, { kind: "stop" });
			process.stdout.write(`stopping ${label(run.meta)}\n`);
		} else {
			process.stdout.write(`${label(run.meta)} is not running (${run.state.status})\n`);
		}
	}
}

function cmdResult(args: Args): void {
	const run = resolveRun(args.positional[0]);
	const report = readReport(run.meta.id);
	if (report === undefined) fail(`${label(run.meta)} has no report yet (${run.state.status})`);
	if (!finished(run.state)) process.stderr.write(`powersa: ${label(run.meta)} is still ${run.state.status}; this is its previous report\n`);
	process.stdout.write(report);
}

async function cmdLog(args: Args): Promise<void> {
	const run = resolveRun(args.positional[0]);
	const file = path.join(runDir(run.meta.id), "log.jsonl");
	const print = (line: string): void => void process.stdout.write(formatLogEntry(JSON.parse(line) as LogEntry) + "\n");
	if (!args.flags.has("--follow")) {
		for (const entry of readJsonLines<LogEntry>(file)) process.stdout.write(formatLogEntry(entry) + "\n");
		return;
	}
	await follow(file, 0, print, () => {
		const state = readState(run.meta.id);
		return finished(state) && state?.status !== "waiting";
	});
}

async function cmdEvents(args: Args): Promise<void> {
	const count = Number(args.options.get("-n") ?? 20);
	const file = eventsFile();
	const events = readJsonLines<SwarmEvent>(file);
	for (const event of events.slice(-count)) process.stdout.write(formatEvent(event) + "\n");
	if (!args.flags.has("--follow")) return;
	const offset = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
	await follow(file, offset, (line) => process.stdout.write(formatEvent(JSON.parse(line) as SwarmEvent) + "\n"), () => false);
}

async function cmdWait(args: Args): Promise<void> {
	const ids = args.positional.map((ref) => resolveRun(ref).meta.id);
	if (ids.length === 0) fail(`missing <run>\n${USAGE}`);
	const timeout = args.options.has("--timeout") ? Number(args.options.get("--timeout")) * 1000 : Infinity;
	const started = Date.now();
	const reported = new Set<string>();
	for (;;) {
		const runs = listRuns().filter((run) => ids.includes(run.meta.id));
		for (const run of runs) {
			if (reported.has(run.meta.id) || (!finished(run.state) && !isLost(run))) continue;
			reported.add(run.meta.id);
			const status = isLost(run) ? "lost" : run.state.status;
			const detail = run.state.status === "done" ? oneLine(readReport(run.meta.id) ?? "", 200) : runNote(run.state);
			process.stdout.write(`${status.padEnd(7)} ${label(run.meta)}${detail ? ` — ${detail}` : ""}\n`);
		}
		if (reported.size === ids.length || (args.flags.has("--any") && reported.size > 0)) return;
		if (Date.now() - started > timeout) {
			process.stderr.write(`powersa: timed out; still busy: ${ids.filter((id) => !reported.has(id)).join(", ")}\n`);
			process.exit(2);
		}
		await sleep(500);
	}
}

// ---------------------------------------------------------------- main

const [command, ...rest] = process.argv.slice(2);
if (command === "__supervise") {
	await supervise(rest[0] ?? fail("__supervise needs a run id"));
	process.exit(0);
}

const args = parseArgs(rest);
if (!command || command === "--help" || command === "-h" || args.flags.has("--help")) {
	process.stdout.write(`${USAGE}\n\nroles: ${listRoles().join(", ")} (in ${rolesDir()})\n`);
	process.exit(0);
}

switch (command) {
	case "spawn":
		await cmdSpawn(args);
		break;
	case "ls":
		cmdLs(args);
		break;
	case "monitor":
		// Loaded on demand: the agent-facing commands should not pay for pi-tui.
		await (await import("./powersa-monitor.ts")).monitor({ all: args.flags.has("--all"), demo: args.flags.has("--demo") });
		break;
	case "send":
		await cmdSend(args);
		break;
	case "reply":
		await cmdReply(args);
		break;
	case "stop":
		cmdStop(args);
		break;
	case "result":
		cmdResult(args);
		break;
	case "log":
		await cmdLog(args);
		break;
	case "events":
		await cmdEvents(args);
		break;
	case "wait":
		await cmdWait(args);
		break;
	default:
		await oneShot(command, args.positional.join(" ").trim(), args);
}
