import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { CodeBlockBackground } from "./config.ts";

export type CodePanel = (row: string) => string;

/** Resolve the active theme for this block only. Never put padding or backgrounds in Pi's highlight cache. */
export function createCodePanel(mode: CodeBlockBackground, theme: Theme, userMessage: boolean): CodePanel | undefined {
	if (mode === "off" || (mode === "auto" && (theme.name !== "niri-desktop" || theme.appearance !== "light"))) {
		return undefined;
	}
	const background = theme.getBgAnsi("selectedBg");
	// Pi wraps the entire user message in userMessageBg, including the space after a short frame.
	const restore = userMessage ? theme.getBgAnsi("userMessageBg") : "\x1b[49m";
	// A highlighter can reset all styles or just the background in the middle of a row.
	return (row) => background + row.replace(/\x1b\[(?:0|49)?m/g, "$&" + background) + restore;
}

/** Native fences need wrapping before shading. The last empty separator is outside the code block. */
export function shadeNativeCode(lines: readonly string[], width: number, panel: CodePanel): string[] {
	return lines.flatMap((line, index) => {
		if (line === "" && index === lines.length - 1) return [line];
		return wrapTextWithAnsi(line, width).map((row) => panel(row + " ".repeat(Math.max(0, width - visibleWidth(row)))));
	});
}
