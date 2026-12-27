import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installKeepAwake } from "../extensions/open-tui/keep-awake/index.ts";
import { startInhibitor } from "../extensions/open-tui/keep-awake/inhibitor.ts";

function session({ idle = true, enabled = true, supported = true, fail = false, hasUI = true } = {}) {
	const handlers = new Map<string, (event: object, ctx: ExtensionContext) => void | Promise<void>>();
	const handles: { stops: number; onFailure: (message: string) => void }[] = [];
	const notifications: string[] = [];
	const footerUpdates: string[] = [];
	const ctx = {
		hasUI,
		isIdle: () => idle,
		ui: hasUI ? {
			notify: (message: string) => notifications.push(message),
			setStatus: (key: string) => footerUpdates.push(key),
		} : undefined,
	} as unknown as ExtensionContext;
	const pi = { on: handlers.set.bind(handlers) } as unknown as ExtensionAPI;
	const sync = installKeepAwake(pi, () => ({ keepAwake: enabled, settingsLanguage: "en" }), (onFailure) => {
		const handle = {
			ready: fail ? Promise.reject(new Error("test failure")) : Promise.resolve(),
			stops: 0,
			stop: async () => { handle.stops++; },
			onFailure,
		};
		handles.push(handle);
		return handle;
	}, supported);
	return {
		handles,
		notifications,
		footerUpdates,
		emit: async (event: string) => handlers.get(event)?.({}, ctx),
		setEnabled: async (next: boolean) => {
			enabled = next;
			await sync(ctx);
		},
	};
}

test("keeps one inhibitor through retries until final settlement without updating the footer", async () => {
	const s = session();
	await s.emit("session_start");
	assert.equal(s.handles.length, 0);
	await s.emit("before_agent_start");
	await s.emit("agent_start");
	await s.emit("agent_end");
	await s.emit("agent_start");
	assert.equal(s.handles.length, 1);
	assert.equal(s.handles[0].stops, 0);
	assert.deepEqual(s.footerUpdates, []);
	await s.emit("agent_settled");
	assert.equal(s.handles[0].stops, 1);
	await s.emit("session_shutdown");
	assert.equal(s.handles[0].stops, 1);
	assert.deepEqual(s.footerUpdates, []);
});

test("reload during work reacquires and shutdown is idempotent", async () => {
	const s = session({ idle: false });
	await s.emit("session_start");
	assert.equal(s.handles.length, 1);
	await s.emit("session_shutdown");
	await s.emit("session_shutdown");
	assert.equal(s.handles[0].stops, 1);
});

test("disabled or unsupported sessions never start a helper", async () => {
	for (const options of [{ enabled: false }, { supported: false }]) {
		const s = session({ idle: false, ...options });
		await s.emit("session_start");
		await s.emit("before_agent_start");
		await s.emit("agent_start");
		await s.emit("agent_settled");
		assert.equal(s.handles.length, 0);
	}
});

test("changing the option during work starts and stops inhibition immediately", async () => {
	const s = session({ idle: false, enabled: false });
	await s.emit("session_start");
	assert.equal(s.handles.length, 0);
	await s.setEnabled(true);
	assert.equal(s.handles.length, 1);
	await s.emit("agent_start");
	assert.equal(s.handles.length, 1);
	await s.setEnabled(false);
	assert.equal(s.handles[0].stops, 1);
	await s.emit("agent_start");
	await s.emit("session_shutdown");
	assert.equal(s.handles.length, 1);
	assert.equal(s.handles[0].stops, 1);
});

test("headless sessions can acquire and release without a UI", async () => {
	const s = session({ hasUI: false });
	await s.emit("agent_start");
	assert.equal(s.handles.length, 1);
	await s.emit("agent_settled");
	assert.equal(s.handles[0].stops, 1);
});

test("startup failure warns without rejecting the agent start", async () => {
	const s = session({ fail: true });
	await s.emit("agent_start");
	assert.equal(s.handles[0].stops, 1);
	assert.match(s.notifications[0], /test failure/);
	await s.emit("session_shutdown");
});

test("unexpected helper exit warns and allows reacquisition without updating the footer", async () => {
	const s = session();
	await s.emit("agent_start");
	s.handles[0].onFailure("disconnected");
	assert.deepEqual(s.footerUpdates, []);
	assert.match(s.notifications[0], /disconnected/);
	await s.emit("agent_start");
	assert.equal(s.handles.length, 2);
	await s.emit("session_shutdown");
});

test("real helper acquires and releases Niri inhibition", {
	skip: process.env.PI_KEEP_AWAKE_INTEGRATION !== "1",
}, async () => {
	const errors: string[] = [];
	const handle = startInhibitor((error) => errors.push(error));
	try {
		await handle.ready;
	} finally {
		await handle.stop();
		await handle.stop();
	}
	assert.deepEqual(errors, []);
});
