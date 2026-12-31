import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getCellDimensions, setCellDimensions, type CellDimensions, type TUI } from "@earendil-works/pi-tui";
import { DEFAULT_WEZTERM_CELL_SIZE_FILE } from "./config.ts";

// Read the inherited TTY's geometry without reading input or changing termios.
const READ_WINSIZE = `
import fcntl, struct, termios
size = fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8))
print(*struct.unpack("HHHH", size))
`;
const CELL_SIZE_REPORT = /^\x1b\[6;(\d+);(\d+)t$/;
const RESIZE_SETTLE_MS = 60;
const FILE_POLL_INTERVAL_MS = 3000;

export function parsePtyCellDimensions(output: string): CellDimensions | undefined {
	const fields = output.trim().split(/\s+/);
	if (fields.length !== 4 || fields.some((value) => !/^\d+$/.test(value))) return undefined;
	const values = fields.map(Number);
	if (values.some((value) => !Number.isSafeInteger(value) || value <= 0)) return undefined;
	const [rows, cols, width, height] = values;
	const widthPx = Math.floor(width / cols);
	const heightPx = Math.floor(height / rows);
	if (widthPx < 1 || widthPx > 1024 || heightPx < 1 || heightPx > 1024) return undefined;
	return { widthPx, heightPx };
}

export function parseCellSizeFile(contents: string): CellDimensions | undefined {
	const fields = contents.trim().split(/\s+/);
	if (fields.length !== 2 || fields.some((value) => !/^\d+$/.test(value))) return undefined;
	const widthPx = Number(fields[0]);
	const heightPx = Number(fields[1]);
	if (!Number.isSafeInteger(widthPx) || !Number.isSafeInteger(heightPx)) return undefined;
	if (widthPx < 1 || widthPx > 1024 || heightPx < 1 || heightPx > 1024) return undefined;
	return { widthPx, heightPx };
}

export function resolveCellSizeFile(path: string, home = homedir()): string {
	const trimmed = path.trim();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(home, trimmed.slice(2));
	return trimmed;
}

function readCellSizeText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function readPtyCellDimensions(signal?: AbortSignal): Promise<CellDimensions | undefined> {
	return new Promise((resolve) => {
		const child = spawn("python3", ["-I", "-S", "-c", READ_WINSIZE], {
			cwd: "/",
			stdio: ["inherit", "pipe", "ignore"],
			signal,
			timeout: 500,
			killSignal: "SIGKILL",
		});
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (output.length + chunk.length > 256) {
				child.kill("SIGKILL");
				resolve(undefined);
				return;
			}
			output += chunk;
		});
		child.stdout.once("error", () => resolve(undefined));
		child.once("error", () => resolve(undefined));
		child.once("close", (code) => resolve(code === 0 ? parsePtyCellDimensions(output) : undefined));
	});
}

function hasTty(): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function hasLinuxTty(): boolean {
	return process.platform === "linux" && hasTty();
}

function isHerdr(): boolean {
	return process.env.TERM_PROGRAM?.toLowerCase() === "herdr";
}

function hasKittyImages(): boolean {
	return getCapabilities().images === "kitty";
}

export interface GeometryRuntime {
	supported(): boolean;
	probe(signal: AbortSignal): Promise<CellDimensions | undefined>;
	get(): CellDimensions;
	set(value: CellDimensions): void;
	watchResize(listener: () => void): () => void;
	afterResize(probe: () => void): () => void;
}

const linuxRuntime: GeometryRuntime = {
	supported: () => process.platform === "linux" && hasLinuxTty() && isHerdr() && hasKittyImages(),
	probe: readPtyCellDimensions,
	get: getCellDimensions,
	set: setCellDimensions,
	watchResize(listener) {
		process.stdout.on("resize", listener);
		// A different client/font can change the pixels without changing rows or columns.
		process.on("SIGWINCH", listener);
		return () => {
			process.stdout.off("resize", listener);
			process.off("SIGWINCH", listener);
		};
	},
	afterResize(probe) {
		const timer = setTimeout(probe, RESIZE_SETTLE_MS);
		timer.unref();
		return () => clearTimeout(timer);
	},
};

export interface CellFileRuntimeOptions {
	supported(): boolean;
	/** Returns the cell-size file contents, or undefined when the file is unavailable. */
	readText(path: string): string | undefined;
	/** Optional terminal resize events in addition to polling the file. */
	watchTerminalResize?(listener: () => void): () => void;
	pollIntervalMs?: number;
}

export function createCellFileRuntime(
	cellSizeFile: string,
	options: CellFileRuntimeOptions,
): GeometryRuntime {
	const path = resolveCellSizeFile(cellSizeFile);
	let lastText: string | undefined;
	let probed = false;
	return {
		supported: () => options.supported(),
		probe: async (signal) => {
			if (signal.aborted) return undefined;
			const text = options.readText(path);
			lastText = text;
			probed = true;
			return text === undefined ? undefined : parseCellSizeFile(text);
		},
		get: getCellDimensions,
		set: setCellDimensions,
		watchResize(listener) {
			const disposers: Array<() => void> = [];
			const unwatchTerminal = options.watchTerminalResize?.(listener);
			if (unwatchTerminal) disposers.push(unwatchTerminal);
			const timer = setInterval(() => {
				if (!probed) return;
				const text = options.readText(path);
				if (text === lastText) return;
				lastText = text;
				listener();
			}, options.pollIntervalMs ?? FILE_POLL_INTERVAL_MS);
			timer.unref?.();
			disposers.push(() => clearInterval(timer));
			return () => {
				for (const dispose of disposers.splice(0)) dispose();
			};
		},
		afterResize(probe) {
			const timer = setTimeout(probe, RESIZE_SETTLE_MS);
			timer.unref();
			return () => clearTimeout(timer);
		},
	};
}

function createWindowsRuntime(cellSizeFile: string): GeometryRuntime {
	return createCellFileRuntime(cellSizeFile, {
		supported: () => process.platform === "win32" && hasTty() && isHerdr() && hasKittyImages(),
		readText: readCellSizeText,
		watchTerminalResize(listener) {
			process.stdout.on("resize", listener);
			return () => process.stdout.off("resize", listener);
		},
	});
}

export function createGeometryRuntime(cellSizeFile: string = DEFAULT_WEZTERM_CELL_SIZE_FILE): GeometryRuntime {
	return process.platform === "win32" ? createWindowsRuntime(cellSizeFile) : linuxRuntime;
}

function sameDimensions(a: CellDimensions, b: CellDimensions | undefined): boolean {
	return b !== undefined && a.widthPx === b.widthPx && a.heightPx === b.heightPx;
}

export function installHerdrImageGeometry(
	ui: Pick<ExtensionUIContext, "onTerminalInput">,
	getTui: () => Pick<TUI, "invalidate" | "requestRender"> | undefined,
	io: GeometryRuntime = createGeometryRuntime(),
): () => void {
	if (!io.supported()) return () => {};

	let native = { ...io.get() };
	let measured: CellDimensions | undefined;
	let applied: CellDimensions | undefined;
	let request: AbortController | undefined;
	let cancelResize: (() => void) | undefined;
	let stopped = false;

	const update = (value: CellDimensions) => {
		io.set(value);
		const tui = getTui();
		tui?.invalidate();
		tui?.requestRender();
	};
	const restore = () => {
		const current = io.get();
		if (sameDimensions(current, applied) && !sameDimensions(current, native)) update(native);
		applied = undefined;
	};
	const probe = async () => {
		if (stopped) return;
		const pending = new AbortController();
		request = pending;
		let value: CellDimensions | undefined;
		try {
			value = await io.probe(pending.signal);
		} catch {
			// A failed or unavailable helper must leave Pi's native handling in place.
		}
		if (request !== pending) return;
		request = undefined;
		measured = value;
		if (!value) {
			restore();
			return;
		}
		const current = io.get();
		if (sameDimensions(current, value)) return;
		if (!sameDimensions(current, applied)) native = { ...current };
		applied = value;
		update(value);
	};
	const cancelProbe = () => {
		request?.abort();
		request = undefined;
	};

	const unsubscribe = ui.onTerminalInput((data) => {
		const match = CELL_SIZE_REPORT.exec(data);
		if (stopped || !match) return undefined;
		const heightPx = Number(match[1]);
		const widthPx = Number(match[2]);
		if (!Number.isSafeInteger(heightPx) || !Number.isSafeInteger(widthPx) || heightPx < 1 || widthPx < 1) return undefined;
		native = { widthPx, heightPx };
		if (!measured || sameDimensions(native, measured)) {
			applied = undefined;
			return undefined;
		}
		// Let Pi process the replacement report and invalidate its image cache.
		applied = measured;
		return { data: `\x1b[6;${measured.heightPx};${measured.widthPx}t` };
	});
	const unwatch = io.watchResize(() => {
		if (stopped) return;
		measured = undefined;
		cancelProbe();
		cancelResize?.();
		cancelResize = io.afterResize(() => {
			cancelResize = undefined;
			void probe();
		});
	});
	void probe();

	return () => {
		if (stopped) return;
		stopped = true;
		cancelResize?.();
		cancelProbe();
		unwatch();
		unsubscribe();
		restore();
	};
}

export function registerImageGeometryCommand(
	pi: ExtensionAPI,
	getCellSizeFile: () => string = () => DEFAULT_WEZTERM_CELL_SIZE_FILE,
): void {
	pi.registerCommand("image-geometry", {
		description: "Show Pi and terminal image cell geometry",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) return;
			const actual = process.platform === "win32"
				? (() => {
					const text = readCellSizeText(resolveCellSizeFile(getCellSizeFile()));
					return text === undefined ? undefined : parseCellSizeFile(text);
				})()
				: process.platform === "linux"
					? await readPtyCellDimensions(ctx.signal).catch(() => undefined)
					: undefined;
			const source = process.platform === "win32" ? "WezTerm" : "PTY";
			const current = getCellDimensions();
			ctx.ui.notify(
				`Pi: ${current.widthPx}×${current.heightPx} px/cell; ${source}: ${actual ? `${actual.widthPx}×${actual.heightPx} px/cell` : "pixel geometry unavailable"}`,
				actual && !sameDimensions(current, actual) ? "warning" : "info",
			);
		},
	});
}
