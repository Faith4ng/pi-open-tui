import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getCellDimensions, setCellDimensions, type CellDimensions, type TUI } from "@earendil-works/pi-tui";

// Read the inherited TTY's geometry without reading input or changing termios.
const READ_WINSIZE = `
import fcntl, struct, termios
size = fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8))
print(*struct.unpack("HHHH", size))
`;
const CELL_SIZE_REPORT = /^\x1b\[6;(\d+);(\d+)t$/;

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

function hasLinuxTty(): boolean {
	return process.platform === "linux" && process.stdin.isTTY === true && process.stdout.isTTY === true;
}

interface GeometryRuntime {
	supported(): boolean;
	probe(signal: AbortSignal): Promise<CellDimensions | undefined>;
	get(): CellDimensions;
	set(value: CellDimensions): void;
	watchResize(listener: () => void): () => void;
	afterResize(probe: () => void): () => void;
}

const runtime: GeometryRuntime = {
	supported: () => hasLinuxTty()
		&& process.env.TERM_PROGRAM?.toLowerCase() === "herdr"
		&& getCapabilities().images === "kitty",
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
		const timer = setTimeout(probe, 60);
		timer.unref();
		return () => clearTimeout(timer);
	},
};

function sameDimensions(a: CellDimensions, b: CellDimensions | undefined): boolean {
	return b !== undefined && a.widthPx === b.widthPx && a.heightPx === b.heightPx;
}

export function installHerdrImageGeometry(
	ui: Pick<ExtensionUIContext, "onTerminalInput">,
	getTui: () => Pick<TUI, "invalidate" | "requestRender"> | undefined,
	io: GeometryRuntime = runtime,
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

export function registerImageGeometryCommand(pi: ExtensionAPI): void {
	pi.registerCommand("image-geometry", {
		description: "Show Pi and Linux PTY image cell geometry",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) return;
			const actual = hasLinuxTty() ? await readPtyCellDimensions(ctx.signal).catch(() => undefined) : undefined;
			const current = getCellDimensions();
			ctx.ui.notify(
				`Pi: ${current.widthPx}×${current.heightPx} px/cell; PTY: ${actual ? `${actual.widthPx}×${actual.heightPx} px/cell` : "pixel geometry unavailable"}`,
				actual && !sameDimensions(current, actual) ? "warning" : "info",
			);
		},
	});
}
