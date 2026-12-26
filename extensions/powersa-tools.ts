/**
 * Tools that let a powersa subagent talk back to its orchestrator. Active only
 * inside a powersa run ($POWERSA_RUN_ID is set by bin/powersa-supervisor.ts);
 * interactive pi sessions never see them.
 *
 * - report_progress(note): a one-line status the orchestrator sees in
 *   `powersa ls` and `powersa log`. Sent through ctx.ui.setStatus, which RPC
 *   mode forwards to the supervisor.
 * - ask_orchestrator(question): blocks until the orchestrator answers with
 *   `powersa reply`. Sent as an input dialog, which RPC mode forwards to the
 *   supervisor and holds open until it responds. Not registered for one-shot
 *   runs ($POWERSA_NO_ASK), where nobody would answer.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Must match ASK_PREFIX and PROGRESS_KEY in bin/powersa-supervisor.ts.
export const ASK_PREFIX = "[powersa] ";
export const PROGRESS_KEY = "powersa";
const ASK_TIMEOUT_MS = 30 * 60 * 1000;

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}

export default function powersaTools(pi: ExtensionAPI) {
	if (!process.env["POWERSA_RUN_ID"]) return;

	pi.registerTool({
		name: "report_progress",
		label: "Report progress",
		description:
			"Tell the orchestrator what you are doing now, in one short line. It sees only the latest note. Does not interrupt your work.",
		promptSnippet: "Post a one-line progress note to the orchestrator that delegated this task",
		promptGuidelines: [
			"Use report_progress at milestones of a long task (found the cause, starting the edit, running tests), not after every tool call.",
		],
		parameters: Type.Object({
			note: Type.String({ description: "One line: what you are doing or have found" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			ctx.ui.setStatus(PROGRESS_KEY, params.note.replace(/\s+/g, " ").trim());
			return text("Noted.");
		},
	});

	if (process.env["POWERSA_NO_ASK"]) return;

	pi.registerTool({
		name: "ask_orchestrator",
		label: "Ask orchestrator",
		description:
			"Ask the orchestrator that delegated this task a question and wait for its answer. Use it for decisions only the orchestrator can make; the wait can take minutes.",
		promptSnippet: "Ask the delegating orchestrator a question and block until it answers",
		promptGuidelines: [
			"Use ask_orchestrator when the task is ambiguous or needs a design decision, instead of guessing. Ask one self-contained question that names the options you see.",
			"Do not use ask_orchestrator for things you can find out yourself by reading code or running commands.",
		],
		parameters: Type.Object({
			question: Type.String({ description: "A self-contained question, with the options you see" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const answer = await ctx.ui.input(`${ASK_PREFIX}${params.question.replace(/\s+/g, " ").trim()}`, undefined, {
				timeout: ASK_TIMEOUT_MS,
				...(signal ? { signal } : {}),
			});
			if (answer === undefined || answer.trim() === "") {
				return text(
					"No answer came back. Proceed with your best judgment, and state the assumption you made in your final report.",
				);
			}
			return text(`Orchestrator answered: ${answer}`);
		},
	});
}
