import { Spacer, type Component, type Container, type TUI } from "@earendil-works/pi-tui";
import { stripAnsi } from "./utils.ts";

type Fields = Record<string, unknown>;

export type LayoutContainer = Pick<
	Container,
	"children" | "render" | "handleMouse" | "invalidate" | "addChild" | "removeChild"
>;

function fields(value: unknown): Fields | undefined {
	return value && typeof value === "object" ? value as Fields : undefined;
}

export function isLayoutContainer(value: unknown): value is LayoutContainer {
	const node = fields(value);
	return !!node && Array.isArray(node.children)
		&& typeof node.render === "function"
		&& typeof node.handleMouse === "function";
}

export function* walkComponents(root: unknown): Generator<Fields> {
	const pending = [root];
	const visited = new Set<object>();
	while (pending.length > 0) {
		const node = fields(pending.pop());
		if (!node || visited.has(node)) continue;
		visited.add(node);
		yield node;
		if (node.layoutRoot) pending.push(node.layoutRoot);
		if (Array.isArray(node.children)) {
			for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
		}
		if (Array.isArray(node.entries)) {
			for (let i = node.entries.length - 1; i >= 0; i--) pending.push(node.entries[i]?.component);
		}
	}
}

export function findContainerContaining(root: unknown, child: Component): LayoutContainer | undefined {
	for (const node of walkComponents(root)) {
		if (isLayoutContainer(node) && node.children.includes(child)) return node;
	}
	return undefined;
}

export interface DocumentContainers {
	header: LayoutContainer;
	loadedResources: LayoutContainer;
	chat: LayoutContainer;
}

/** Locate Pi's [header, loaded resources, chat] document containers in inline and fullscreen layouts. */
export function findDocumentContainers(tui: TUI): DocumentContainers | undefined {
	for (const root of [tui.children?.[0], fields(tui)?.layoutRoot]) {
		const entries = fields(root)?.entries;
		const viewport = Array.isArray(entries) && fields(entries[0])?.component;
		const doc = isLayoutContainer(viewport) && viewport.children.length === 1 ? viewport.children[0] : root;
		if (!isLayoutContainer(doc) || doc.children.length !== 3 || !doc.children.every(isLayoutContainer)) continue;
		const [header, loadedResources, chat] = doc.children;
		if (!header || !loadedResources || !chat) continue;
		// Reject an editor container that happens to sit in the document slot: it accepts text input.
		let editor = false;
		for (const node of walkComponents(chat)) {
			if (typeof node.getText === "function" && typeof node.setText === "function" && typeof node.handleInput === "function") {
				editor = true;
				break;
			}
		}
		if (!editor) return { header, loadedResources, chat };
	}
	return undefined;
}

export function isOneLineSpacer(component: unknown): boolean {
	if (component instanceof Spacer) return (component as unknown as { lines?: unknown }).lines === 1;
	const node = fields(component);
	return node?.lines === 1 && typeof node.setLines === "function";
}

function isNewSessionNotice(component: Component): boolean {
	const build = (component as unknown as { build?: unknown }).build;
	if (typeof build !== "function") return false;
	try {
		const text = (build as () => unknown).call(component);
		return typeof text === "string" && stripAnsi(text).includes("New session started");
	} catch {
		return false;
	}
}

/**
 * Removes the extra spacers Pi puts around `/new`'s confirmation line so the loaded
 * resources block stays one blank line above it. Only the confirmation itself is matched,
 * leaving normal messages and the resource listing untouched.
 */
export function installSessionSpacing(getTui: () => TUI | undefined): () => void {
	let active = true;
	let tui: TUI | undefined;
	let chat: LayoutContainer | undefined;
	let loadedResources: LayoutContainer | undefined;
	let restoreAddChild: (() => void) | undefined;
	let patchedAddChild: LayoutContainer["addChild"] | undefined;

	const detach = () => {
		if (restoreAddChild) restoreAddChild();
		restoreAddChild = undefined;
		patchedAddChild = undefined;
		tui = undefined;
		chat = undefined;
		loadedResources = undefined;
	};

	const currentTui = getTui();
	const containers = currentTui ? findDocumentContainers(currentTui) : undefined;
	if (containers) {
		tui = currentTui;
		chat = containers.chat;
		loadedResources = containers.loadedResources;
		const target = chat;
		const original = target.addChild;
		const descriptor = Object.getOwnPropertyDescriptor(target, "addChild");
		patchedAddChild = function (this: LayoutContainer, child: Component) {
			const notice = active && this === chat && isNewSessionNotice(child);
			original.call(this, child);
			if (!notice) return;
			const index = this.children.indexOf(child);
			if (index > 0 && isOneLineSpacer(this.children[index - 1])) {
				this.children.splice(index - 1, 1);
			}
			const last = loadedResources?.children.at(-1);
			if (loadedResources && last && isOneLineSpacer(last)) {
				loadedResources.removeChild(last);
			}
			tui?.requestRender();
		};
		target.addChild = patchedAddChild;
		restoreAddChild = () => {
			// Keep a wrapper installed by another extension or a newer copy.
			if (target.addChild !== patchedAddChild) return;
			if (descriptor) Object.defineProperty(target, "addChild", descriptor);
			else Reflect.deleteProperty(target, "addChild");
		};
	}
	return () => {
		if (!active) return;
		active = false;
		detach();
	};
}
