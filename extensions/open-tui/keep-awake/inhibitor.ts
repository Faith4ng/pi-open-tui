import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface Inhibitor {
	ready: Promise<void>;
	stop(): Promise<void>;
}

export function startInhibitor(onFailure: (message: string) => void): Inhibitor {
	const child = spawn("python3", [fileURLToPath(new URL("./inhibit.py", import.meta.url))], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stopping = false;
	let acquired = false;
	let output = "";
	let errors = "";
	let resolveReady!: () => void;
	let rejectReady!: (error: Error) => void;
	const ready = new Promise<void>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	const timeout = setTimeout(() => {
		rejectReady(new Error("Idle inhibitor startup timed out"));
		child.kill("SIGKILL");
	}, 5000);
	timeout.unref();
	child.stdout.on("data", (data: Buffer) => {
		output = (output + data.toString()).slice(-1024);
		if (!acquired && output.includes("ready\n")) {
			acquired = true;
			clearTimeout(timeout);
			resolveReady();
		}
	});
	child.stderr.on("data", (data: Buffer) => {
		errors = (errors + data.toString()).slice(-2048);
	});
	// The helper may exit before stdin is closed, e.g. if the desktop exits.
	child.stdin.on("error", () => {});
	child.on("error", (error) => rejectReady(error));
	const closed = new Promise<void>((resolve) => {
		child.once("close", (code, signal) => {
			clearTimeout(timeout);
			const message = errors.trim() || `Idle inhibitor exited (${signal ?? code})`;
			if (!acquired) rejectReady(new Error(message));
			else if (!stopping) onFailure(message);
			resolve();
		});
	});
	let stopped: Promise<void> | undefined;
	return {
		ready,
		stop() {
			if (stopped) return stopped;
			stopping = true;
			child.stdin.end();
			const kill = setTimeout(() => child.kill("SIGKILL"), 1000);
			kill.unref();
			stopped = closed.finally(() => clearTimeout(kill));
			return stopped;
		},
	};
}
