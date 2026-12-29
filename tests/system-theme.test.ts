import assert from "node:assert/strict";
import test from "node:test";
import { installSystemTheme, type SystemThemeRuntime } from "../extensions/open-tui/system-theme.ts";

type ThemeUi = Parameters<typeof installSystemTheme>[0];

async function flush() {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

function createHarness(options: { supported?: boolean; initialLight?: boolean | undefined; startTheme?: string; darkTheme?: string } = {}) {
	let light: boolean | undefined = options.initialLight ?? false;
	let intervalCallback: (() => void) | undefined;
	let currentTheme = { name: options.startTheme ?? "paper-daylight" };
	const calls: string[] = [];
	const timers: Array<{ delay: number; fn: () => void; cleared: boolean }> = [];
	const ui = {
		get theme() {
			return currentTheme;
		},
		getTheme(name: string) {
			return name === "missing" ? undefined : { name };
		},
		setTheme(theme: { name?: string }) {
			const name = theme.name ?? "";
			calls.push(name);
			currentTheme = { name };
			return { success: true };
		},
	} as unknown as ThemeUi;
	const io: SystemThemeRuntime = {
		supported: () => options.supported ?? true,
		readLightMode: async () => light,
		setInterval(callback) {
			intervalCallback = callback;
			return 1 as unknown as ReturnType<typeof setInterval>;
		},
		clearInterval() {
			intervalCallback = undefined;
		},
		setTimeout(callback, ms) {
			const timer = { delay: ms, fn: callback, cleared: false };
			timers.push(timer);
			return timer as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimeout(handle) {
			(handle as unknown as { cleared: boolean }).cleared = true;
		},
	};
	const config = { enabled: true, lightTheme: "paper-daylight", darkTheme: options.darkTheme ?? "catppuccin-mocha" };
	const cleanup = installSystemTheme(ui, () => config, io);
	return {
		calls,
		timers,
		ui,
		runTimer: (delay: number) => {
			const timer = timers.find((item) => item.delay === delay && !item.cleared);
			timer?.fn();
		},
		tick: () => intervalCallback?.(),
		setLight: (value: boolean | undefined) => {
			light = value;
		},
		setThemeExternally: (name: string) => {
			currentTheme = { name };
		},
		cleanup,
	};
}

test("applies the system theme in memory and re-applies after reload flow", async () => {
	const h = createHarness({ initialLight: false });
	try {
		await flush();
		assert.deepEqual(h.calls, ["catppuccin-mocha"]);
		assert.deepEqual(h.timers.map((timer) => timer.delay), [0, 250]);

		// Pi's applyFromSettings runs after session_start during /reload and restores settings.json's theme.
		h.setThemeExternally("paper-daylight");
		h.runTimer(0);
		assert.deepEqual(h.calls, ["catppuccin-mocha", "catppuccin-mocha"]);
	} finally {
		h.cleanup();
	}
});

test("follows OS appearance changes and ignores unavailable readings", async () => {
	const h = createHarness({ initialLight: false });
	try {
		await flush();
		assert.deepEqual(h.calls, ["catppuccin-mocha"]);

		h.setLight(true);
		h.tick();
		await flush();
		assert.deepEqual(h.calls, ["catppuccin-mocha", "paper-daylight"]);

		h.setLight(undefined);
		h.tick();
		await flush();
		assert.deepEqual(h.calls, ["catppuccin-mocha", "paper-daylight"]);

		h.setLight(false);
		h.tick();
		await flush();
		assert.deepEqual(h.calls, ["catppuccin-mocha", "paper-daylight", "catppuccin-mocha"]);
	} finally {
		h.cleanup();
	}
});

test("skips switching when the theme already matches or is unavailable", async () => {
	const matching = createHarness({ initialLight: true, startTheme: "paper-daylight" });
	await flush();
	assert.deepEqual(matching.calls, []);
	matching.cleanup();

	const missing = createHarness({ initialLight: false, darkTheme: "missing" });
	await flush();
	assert.deepEqual(missing.calls, []);
	missing.cleanup();
});

test("unsupported platforms and cleanup stop all work", async () => {
	const unsupported = createHarness({ supported: false });
	await flush();
	assert.deepEqual(unsupported.calls, []);
	assert.equal(unsupported.timers.length, 0);

	const h = createHarness({ initialLight: false });
	await flush();
	assert.deepEqual(h.calls, ["catppuccin-mocha"]);
	h.cleanup();
	assert.ok(h.timers.every((timer) => timer.cleared));
	h.tick();
	await flush();
	assert.deepEqual(h.calls, ["catppuccin-mocha"]);
});
