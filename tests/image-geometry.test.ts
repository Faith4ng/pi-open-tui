import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { CellDimensions } from "@earendil-works/pi-tui";
import {
	createCellFileRuntime,
	installHerdrImageGeometry,
	parseCellSizeFile,
	parsePtyCellDimensions,
	resolveCellSizeFile,
} from "../extensions/open-tui/image-geometry.ts";

const FALLBACK = { widthPx: 9, heightPx: 18 };
const HERDR = { widthPx: 14, heightPx: 32 };
const NATIVE = { widthPx: 10, heightPx: 20 };

type InputHandler = Parameters<ExtensionUIContext["onTerminalInput"]>[0];
type GeometryRuntime = NonNullable<Parameters<typeof installHerdrImageGeometry>[2]>;

function setup(supported = true) {
	let dimensions = FALLBACK;
	let onInput: InputHandler | undefined;
	let onResize: (() => void) | undefined;
	let target = "regular";
	const timers = new Set<() => void>();
	const probes: Array<{ signal: AbortSignal; resolve: (value: CellDimensions | undefined) => void }> = [];
	const invalidations: string[] = [];
	const renders: string[] = [];
	const ui = {
		onTerminalInput(handler: InputHandler) {
			onInput = handler;
			return () => { onInput = undefined; };
		},
	};
	const runtime: GeometryRuntime = {
		supported: () => supported,
		get: () => dimensions,
		set: (value) => { dimensions = value; },
		probe: (signal) => new Promise((resolve) => { probes.push({ signal, resolve }); }),
		watchResize(listener) {
			onResize = listener;
			return () => { onResize = undefined; };
		},
		afterResize(callback) {
			timers.add(callback);
			return () => { timers.delete(callback); };
		},
	};
	const cleanup = installHerdrImageGeometry(ui, () => {
		const id = target;
		return {
			invalidate: () => { invalidations.push(id); },
			requestRender: () => { renders.push(id); },
		};
	}, runtime);

	return {
		cleanup,
		probes,
		invalidations,
		renders,
		dimensions: () => dimensions,
		setNative: runtime.set,
		setTarget: (id: string) => { target = id; },
		listening: () => Boolean(onInput || onResize),
		report: (data: string) => onInput?.(data),
		resize: () => onResize?.(),
		pendingResizeCount: () => timers.size,
		runResize() {
			for (const callback of [...timers]) {
				timers.delete(callback);
				callback();
			}
		},
	};
}

async function completeProbe(fixture: ReturnType<typeof setup>, index: number, value: CellDimensions | undefined) {
	fixture.probes[index]!.resolve(value);
	await Promise.resolve();
}

test("parses PTY pixels per cell and rejects unavailable or invalid geometry", () => {
	assert.deepEqual(parsePtyCellDimensions("38 70 980 1216\n"), HERDR);
	assert.deepEqual(parsePtyCellDimensions("30 80 961 841"), { widthPx: 12, heightPx: 28 });
	assert.deepEqual(parsePtyCellDimensions("30 80 960 750"), { widthPx: 12, heightPx: 25 });
	for (const value of ["", "0 80 800 600", "30 0 800 600", "30 80 0 0", "30 80 1 1",
		"30 80 800", "30 80 800 600 extra", "30 80 -800 600", "30.5 80 800 600", "1 1 1025 1"]) {
		assert.equal(parsePtyCellDimensions(value), undefined, value);
	}
});

test("parses WezTerm cell-size files and resolves home paths", () => {
	assert.deepEqual(parseCellSizeFile("19 43\n"), { widthPx: 19, heightPx: 43 });
	assert.deepEqual(parseCellSizeFile("  8 16  "), { widthPx: 8, heightPx: 16 });
	for (const value of ["", "0 43", "19 0", "19", "19 43 extra", "19.5 43", "-19 43", "1 1025"]) {
		assert.equal(parseCellSizeFile(value), undefined, value);
	}
	assert.equal(resolveCellSizeFile("~", "/home/u"), "/home/u");
	assert.equal(resolveCellSizeFile("~/cells.txt", "/home/u"), join("/home/u", "cells.txt"));
	assert.equal(resolveCellSizeFile("~\\cells.txt", "/home/u"), join("/home/u", "cells.txt"));
	assert.equal(resolveCellSizeFile(" /tmp/cells.txt ", "/home/u"), "/tmp/cells.txt");
});

test("file runtime probes the cell-size file, polls changes, and forwards terminal resizes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let text: string | undefined = "19 43";
	let terminalResize: (() => void) | undefined;
	let resizes = 0;
	const runtime = createCellFileRuntime("~/cells.txt", {
		supported: () => true,
		readText: () => text,
		watchTerminalResize(listener) {
			terminalResize = listener;
			return () => { terminalResize = undefined; };
		},
		pollIntervalMs: 3000,
	});
	assert.equal(runtime.supported(), true);
	const cleanupResize = runtime.watchResize(() => { resizes++; });
	assert.deepEqual(await runtime.probe(new AbortController().signal), { widthPx: 19, heightPx: 43 });
	t.mock.timers.tick(3000);
	assert.equal(resizes, 0, "unchanged file does not notify");
	text = "20 44";
	t.mock.timers.tick(3000);
	assert.equal(resizes, 1, "changed file notifies");
	text = undefined;
	t.mock.timers.tick(3000);
	assert.equal(resizes, 2, "deleted file notifies");
	assert.equal(await runtime.probe(new AbortController().signal), undefined);
	terminalResize?.();
	assert.equal(resizes, 3, "terminal resize notifies");
	cleanupResize();
	assert.equal(terminalResize, undefined);
	t.mock.timers.tick(3000);
	assert.equal(resizes, 3, "cleanup stops polling");
});

test("unsupported terminals never subscribe or probe", () => {
	const h = setup(false);
	assert.equal(h.listening(), false);
	assert.equal(h.probes.length, 0);
	h.cleanup();
	assert.deepEqual(h.dimensions(), FALLBACK);
});

test("uses the startup geometry and only rewrites a differing cell-size report", async (t) => {
	const h = setup();
	t.after(h.cleanup);
	assert.equal(h.listening(), true);
	assert.equal(h.probes.length, 1);
	await completeProbe(h, 0, HERDR);
	assert.deepEqual(h.dimensions(), HERDR);
	assert.deepEqual(h.invalidations, ["regular"]);
	assert.deepEqual(h.renders, ["regular"]);

	for (const data of ["a", "\x1b[6;0;0t", "\x1b[6;32;14t", "\x1b[6;18;9t\x1b[6;20;10t"]) {
		assert.equal(h.report(data), undefined);
	}
	assert.deepEqual(h.report("\x1b[6;20;10t"), { data: "\x1b[6;32;14t" });
	assert.equal(h.probes.length, 1, "reading terminal reports must not launch probes");
	h.cleanup();
	h.cleanup();
	assert.equal(h.listening(), false);
	assert.deepEqual(h.dimensions(), NATIVE, "restore the most recent original report");
	assert.deepEqual(h.invalidations, ["regular", "regular"]);
});

test("coalesces resize events, accepts native reports while probing, and discards stale probes", async (t) => {
	const h = setup();
	t.after(h.cleanup);
	await completeProbe(h, 0, HERDR);

	h.resize();
	h.resize();
	assert.equal(h.pendingResizeCount(), 1);
	assert.equal(h.report("\x1b[6;20;10t"), undefined, "do not rewrite with a stale measurement");
	h.setNative(NATIVE);
	h.runResize();
	assert.equal(h.probes.length, 2);
	h.resize();
	assert.equal(h.probes[1]!.signal.aborted, true);
	h.runResize();
	h.setTarget("fullscreen");

	await completeProbe(h, 1, HERDR);
	assert.deepEqual(h.dimensions(), NATIVE);
	const next = { widthPx: 12, heightPx: 28 };
	await completeProbe(h, 2, next);
	assert.deepEqual(h.dimensions(), next);
	assert.deepEqual(h.invalidations, ["regular", "fullscreen"]);
	assert.deepEqual(h.renders, ["regular", "fullscreen"]);

	h.resize();
	h.runResize();
	await completeProbe(h, 3, next);
	assert.deepEqual(h.invalidations, ["regular", "fullscreen"], "unchanged geometry does not repaint");
});

test("a failed probe falls back to Pi's own metrics", async (t) => {
	const h = setup();
	t.after(h.cleanup);
	await completeProbe(h, 0, HERDR);
	h.resize();
	h.runResize();
	await completeProbe(h, 1, undefined);
	assert.deepEqual(h.dimensions(), FALLBACK);
	assert.equal(h.report("\x1b[6;20;10t"), undefined);
});

test("cleanup cancels scheduled and in-flight work without overwriting a newer host value", async (t) => {
	const h = setup();
	t.after(h.cleanup);
	await completeProbe(h, 0, HERDR);
	h.resize();
	h.runResize();
	h.resize();
	assert.equal(h.probes[1]!.signal.aborted, true);
	assert.equal(h.pendingResizeCount(), 1);
	h.setNative(NATIVE);
	h.cleanup();
	assert.equal(h.pendingResizeCount(), 0);
	assert.equal(h.listening(), false);
	h.runResize();
	await completeProbe(h, 1, HERDR);
	assert.equal(h.probes.length, 2);
	assert.deepEqual(h.dimensions(), NATIVE);
	assert.deepEqual(h.invalidations, ["regular"]);
});
