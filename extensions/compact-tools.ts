/**
 * Message presentation tweaks for Pi's trace UI: transparent user messages
 * with a compact bold purple rail, one separator before an assistant message's
 * first tool row, and the hidden-thinking label. Tool rows are rendered by
 * pi-open-tui's compact tool view (toolView.mode: "compact").
 */

import {
	AssistantMessageComponent,
	type ExtensionAPI,
	type Theme,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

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

export default function compactTools(pi: ExtensionAPI) {
	let activeTheme: Theme | undefined;
	const restoreMessages = installMessageTweaks(() => activeTheme);
	pi.on("session_start", (_event, ctx) => {
		activeTheme = ctx.ui.theme;
		ctx.ui.setHiddenThinkingLabel("бр бр бр...");
	});
	pi.on("session_shutdown", restoreMessages);
}
