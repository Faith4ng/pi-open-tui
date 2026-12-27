import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpenTuiConfig } from "../config.ts";
import { startInhibitor, type Inhibitor } from "./inhibitor.ts";

type KeepAwakeConfig = Pick<OpenTuiConfig, "keepAwake" | "settingsLanguage">;

export function installKeepAwake(
	pi: ExtensionAPI,
	getConfig: () => KeepAwakeConfig,
	open = startInhibitor,
	supported = process.platform === "linux"
		&& (process.env.XDG_CURRENT_DESKTOP ?? "").split(":").some((name) => name.toLowerCase() === "niri")
		&& !!process.env.DBUS_SESSION_BUS_ADDRESS,
): (ctx: ExtensionContext) => Promise<void> {
	let current: Inhibitor | undefined;

	const warn = (ctx: ExtensionContext, message: string) => {
		if (!ctx.hasUI) return;
		const prefix = getConfig().settingsLanguage === "zh" ? "Agent 保持唤醒失败" : "Keep awake failed";
		ctx.ui.notify(`${prefix}: ${message}`, "warning");
	};

	async function acquire(ctx: ExtensionContext) {
		if (!supported || !getConfig().keepAwake) return;
		if (!current) {
			const handle = open((message) => {
				if (current !== handle) return;
				current = undefined;
				warn(ctx, message);
			});
			current = handle;
		}
		const handle = current;
		try {
			await handle.ready;
		} catch (error) {
			if (current !== handle) return;
			current = undefined;
			await handle.stop();
			warn(ctx, error instanceof Error ? error.message : String(error));
		}
	}

	async function release() {
		const handle = current;
		current = undefined;
		await handle?.stop();
	}

	async function sync(ctx: ExtensionContext) {
		if (!getConfig().keepAwake) {
			await release();
		} else if (!ctx.isIdle()) {
			await acquire(ctx);
		}
	}

	// After this session's config is loaded, reacquire if a reload interrupted active work.
	pi.on("session_start", (_event, ctx) => sync(ctx));
	pi.on("before_agent_start", (_event, ctx) => acquire(ctx));
	pi.on("agent_start", (_event, ctx) => acquire(ctx));
	// agent_end is too early: retries, queued work and compaction may still follow.
	pi.on("agent_settled", release);
	pi.on("session_shutdown", release);

	return sync;
}
