import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Component, Focusable } from "@earendil-works/pi-tui";

const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("Pass the installed @earendil-works/pi-coding-agent package directory as the first argument.");
const { loadExtensions } = await import(pathToFileURL(resolve(packageRoot, "dist/core/extensions/loader.js")).href);
const { initTheme } = await import(pathToFileURL(resolve(packageRoot, "dist/modes/interactive/theme/theme.js")).href);
initTheme("dark", false);
const require = createRequire(resolve(packageRoot, "package.json"));
const { Container, CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth }: typeof import("@earendil-works/pi-tui") =
	await import(pathToFileURL(require.resolve("@earendil-works/pi-tui")).href);

test("ask_user handles encoded keys and publishes new render lines inside a cached Pi Container", async () => {
	const loaded = await loadExtensions([join(import.meta.dirname, "index.ts")], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const tool = loaded.extensions[0].tools.get("ask_user").definition;
	const parent = new Container();
	const tui = { terminal: { rows: 24 }, requestRender() {} };
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
	const keys = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.cancel": "x" });
	let component: (Component & Focusable) | undefined;
	const result = tool.execute("test-call", { question: "Which one?", options: ["A", "B"] }, undefined, undefined, {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => Component & Focusable) =>
				new Promise((done) => {
					component = factory(tui, theme, keys, done);
					component.focused = true;
					parent.addChild(component);
				}),
		},
	});
	assert.ok(component);
	const input = component.handleInput?.bind(component);
	assert.ok(input);

	const choices = Object.freeze(parent.render(80));
	assert.match(choices.join("\n"), /> 1\. A/);
	assert.strictEqual(parent.render(80), choices);
	input("\x1b[51u"); // CSI-u: 3 selects the custom response.
	const editor = Object.freeze(component.render(80));
	assert.strictEqual(component.render(80), editor);
	assert.notStrictEqual(parent.render(80), choices);
	assert.ok(editor.some((line) => line.includes(CURSOR_MARKER)));

	input("draft");
	input("\x1b[27;2;65~"); // xterm modifyOtherKeys: Shift+A
	input("\x1b[27;2;127~"); // xterm modifyOtherKeys: Shift+Backspace
	input("\x1b[27;2;58~"); // xterm modifyOtherKeys: Shift+;
	input("\x1b[66;2u"); // CSI-u: Shift+B
	assert.match(parent.render(80).join("\n"), /draft:B/);
	assert.doesNotMatch(editor.join("\n"), /draft/);
	assert.doesNotMatch(choices.join("\n"), /Your response/);
	const narrow = parent.render(12);
	assert.ok(narrow.every((line) => visibleWidth(line) <= 12));

	input("x");
	assert.match(parent.render(80).join("\n"), /draft saved/);
	input("3");
	input("\r");
	assert.equal((await result).details.response, "draft:B");
});
