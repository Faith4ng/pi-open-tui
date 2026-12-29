import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { SystemThemeConfig } from "./config.ts";

const execFileAsync = promisify(execFile);
const POLL_INTERVAL_MS = 2000;

type ThemeUi = Pick<ExtensionUIContext, "theme" | "getTheme" | "setTheme">;

export interface SystemThemeRuntime {
	supported(): boolean;
	/** Current OS app appearance: true for light, false for dark, undefined when unavailable. */
	readLightMode(): Promise<boolean | undefined>;
	setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
	clearInterval(handle: ReturnType<typeof setInterval>): void;
	setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
	clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

async function readWindowsLightMode(): Promise<boolean | undefined> {
	try {
		const regExe = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\reg.exe`;
		const { stdout } = await execFileAsync(
			regExe,
			[
				"query",
				"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
				"/v",
				"AppsUseLightTheme",
			],
			{ windowsHide: true },
		);
		const match = /AppsUseLightTheme\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(stdout);
		return match ? Number.parseInt(match[1], 16) === 1 : undefined;
	} catch {
		return undefined;
	}
}

const defaultRuntime: SystemThemeRuntime = {
	supported: () => process.platform === "win32",
	readLightMode: readWindowsLightMode,
	setInterval(callback, ms) {
		const handle = setInterval(callback, ms);
		handle.unref?.();
		return handle;
	},
	clearInterval(handle) {
		clearInterval(handle);
	},
	setTimeout(callback, ms) {
		const handle = setTimeout(callback, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout(handle) {
		clearTimeout(handle);
	},
};

/**
 * Follow the OS light/dark appearance and switch Pi's active theme.
 *
 * The theme is loaded as a Theme instance and applied in memory, so Pi's own
 * theme setting in settings.json is left untouched.
 */
export function installSystemTheme(
	ui: ThemeUi,
	getConfig: () => SystemThemeConfig,
	io: SystemThemeRuntime = defaultRuntime,
): () => void {
	if (!io.supported()) return () => {};

	let stopped = false;
	let checking = false;
	let current: boolean | undefined;
	const deferred = new Set<ReturnType<typeof setTimeout>>();

	const schedule = (delay: number, callback: () => void) => {
		const handle = io.setTimeout(() => {
			deferred.delete(handle);
			if (!stopped) callback();
		}, delay);
		deferred.add(handle);
	};

	const apply = (light: boolean) => {
		const config = getConfig();
		const name = light ? config.lightTheme : config.darkTheme;
		if (!name || ui.theme?.name === name) return;
		const theme = ui.getTheme(name);
		if (!theme) return;
		ui.setTheme(theme);
	};

	const applyWithRetry = (light: boolean) => {
		apply(light);
		// Pi applies its saved theme setting again after session_start during /reload
		// and session rebinds, so re-apply once that flow has finished.
		schedule(0, () => apply(light));
		schedule(250, () => apply(light));
	};

	const probe = async (initial: boolean) => {
		if (stopped || checking) return;
		checking = true;
		try {
			const light = await io.readLightMode();
			if (stopped || light === undefined) return;
			if (light !== current) {
				current = light;
				if (initial) applyWithRetry(light);
				else apply(light);
			}
		} finally {
			checking = false;
		}
	};

	void probe(true);
	const timer = io.setInterval(() => {
		void probe(false);
	}, POLL_INTERVAL_MS);

	return () => {
		if (stopped) return;
		stopped = true;
		io.clearInterval(timer);
		for (const handle of deferred) io.clearTimeout(handle);
		deferred.clear();
	};
}
