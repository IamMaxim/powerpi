/**
 * Caps bash grep/rg commands at a short timeout so a broad search cannot hang
 * a turn. Commands are never blocked, and shorter explicit timeouts are kept.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SEARCH_TIMEOUT_SECONDS = 30;

const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "rgrep", "rg"]);
const WRAPPERS = new Set(["sudo", "env", "command", "builtin", "nohup", "time", "timeout", "xargs"]);

export function isSearchCommand(command: string): boolean {
	return command.split(/[|;&\n()`]+/).some((segment) => {
		const words = segment.trim().split(/\s+/);
		const head = words.find((word, index) => {
			if (!word || /^\w+=/.test(word) || WRAPPERS.has(word)) return false;
			if (index > 0 && /^[-\d]/.test(word)) return false;
			return true;
		});
		return head !== undefined && SEARCH_COMMANDS.has(head.replace(/^.*\//, ""));
	});
}

export default function searchTimeout(pi: ExtensionAPI) {
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return;
		const input = event.input as Record<string, unknown> | undefined;
		if (!input || typeof input["command"] !== "string" || !isSearchCommand(input["command"])) return;

		const timeout = input["timeout"];
		if (timeout === undefined || (typeof timeout === "number" && timeout > SEARCH_TIMEOUT_SECONDS)) {
			input["timeout"] = SEARCH_TIMEOUT_SECONDS;
		}
	});
}
