/**
 * Offline integration tests using the installed Pi loader and mocked UI/context.
 * Run: node safety-guard/extension-test.ts /path/to/@earendil-works/pi-coding-agent
 * No sessions, models, shell commands, or MCP servers are started.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { APPROVAL_TIMEOUT_MS } from "./runtime.ts";

const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("Pass the installed @earendil-works/pi-coding-agent package directory as the first argument.");
const { loadExtensions } = await import(pathToFileURL(resolve(packageRoot, "dist/core/extensions/loader.js")).href);
const { initTheme } = await import(pathToFileURL(resolve(packageRoot, "dist/modes/interactive/theme/theme.js")).href);
initTheme("dark", false);
const require = createRequire(resolve(packageRoot, "package.json"));
const { visibleWidth } = await import(pathToFileURL(require.resolve("@earendil-works/pi-tui")).href);

type Component = {
	render(width: number): readonly string[];
	handleInput(data: string): void;
	dispose(): void;
	capturesViewportInput: boolean;
};

async function harness(mode: "tui" | "rpc" | "print" | "json" = "tui") {
	const loaded = await loadExtensions([join(import.meta.dirname, "index.ts")], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const extension = loaded.extensions[0];
	const messages: { content: string; options: unknown }[] = [];
	loaded.runtime.sendMessage = (message: { content: string }, options: unknown) => messages.push({ content: message.content, options });
	const notifications: string[] = [];
	const statuses: (string | undefined)[] = [];
	let component: Component | undefined;
	let rpcResponse: ((approved: boolean) => void) | undefined;
	let prompts = 0;
	let renders = 0;
	let aborts = 0;
	let toolCalls = 0;
	let lastToolCallId: string | undefined;
	const controller = new AbortController();
	const keyMap: Record<string, string> = {
		"tui.select.up": "k", "tui.select.down": "j",
		"tui.select.pageUp": "[", "tui.select.pageDown": "]", "tui.select.cancel": "x",
	};
	const tui = { terminal: { rows: 24 }, requestRender: () => renders++ };
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
	const keys = {
		getKeys: (action: string) => keyMap[action] ? [keyMap[action]] : [],
		matches: (data: string, action: string) => data === keyMap[action],
	};
	const ctx = {
		mode, hasUI: mode === "tui" || mode === "rpc", signal: controller.signal, cwd: process.cwd(),
		sessionManager: {
			getSessionId: () => "test-session",
			getSessionFile: () => "/tmp/test-session.jsonl",
		},
		abort: () => { aborts++; controller.abort(); },
		ui: {
			setStatus: (_key: string, value: string | undefined) => statuses.push(value),
			notify: (value: string) => notifications.push(value),
			custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (approved: boolean) => void) => Component, options: { blocked: { kind: string } }) => {
				assert.equal(mode, "tui");
				assert.equal(options.blocked.kind, "permission");
				prompts++;
				return new Promise<boolean>((resolve) => {
					let finished = false;
					let current: Component | undefined;
					const done = (approved: boolean) => {
						if (finished) return;
						finished = true;
						current?.dispose();
						resolve(approved);
					};
					current = factory(tui, theme, keys, done);
					component = current;
					if (finished) current.dispose();
				});
			},
			confirm: async (_title: string, message: string, options: { signal: AbortSignal }) => {
				assert.equal(mode, "rpc");
				assert.match(message, /30 minutes/);
				prompts++;
				return new Promise<boolean>((resolve) => {
					const onAbort = () => finish(false);
					const finish = (approved: boolean) => {
						options.signal.removeEventListener("abort", onAbort);
						resolve(approved);
					};
					rpcResponse = finish;
					if (options.signal.aborted) onAbort();
					else options.signal.addEventListener("abort", onAbort, { once: true });
				});
			},
		},
	};
	async function emit(name: string, event: Record<string, unknown> = {}) {
		let result;
		for (const handler of extension.handlers.get(name) ?? []) result = await handler(event, ctx);
		return result;
	}
	const startEvent = { messageType: "custom", systemPromptOptions: { sections: {} as Record<string, string> } };
	await emit("session_start");
	await emit("before_agent_start", startEvent);
	return {
		ctx, emit, startEvent, messages, notifications, statuses, tui, controller,
		get component() { assert.ok(component); return component; },
		get prompts() { return prompts; },
		get renders() { return renders; },
		get aborts() { return aborts; },
		rpcRespond: (approved: boolean) => { assert.ok(rpcResponse); rpcResponse(approved); },
		command: (args: string) => extension.commands.get("safety").handler(args, ctx),
		tool: (command = "rm /nonexistent-safety-guard-test", toolName = "bash") => {
			lastToolCallId = `test-call-${++toolCalls}`;
			return emit("tool_call", {
				type: "tool_call", toolName, toolCallId: lastToolCallId, input: { command },
			});
		},
		finishTool: (options: { isError?: boolean; durationMs?: number } = {}) => {
			assert.ok(lastToolCallId);
			return emit("tool_execution_end", {
				type: "tool_execution_end", toolName: "bash", toolCallId: lastToolCallId,
				result: {}, isError: options.isError ?? false, durationMs: options.durationMs,
			});
		},
	};
}

test("unattended denies guarded commands, preserves allowed commands, and supplies guidance", async () => {
	const h = await harness();
	await h.command("unattended");
	await h.emit("before_agent_start", h.startEvent);
	assert.match(h.startEvent.systemPromptOptions.sections.safety_guard, /mode: unattended/);
	const result = await h.tool();
	assert.equal(result.block, true);
	assert.match(result.reason, /Do not retry.*another command, script, or tool/);
	assert.match(result.reason, /continue independent permitted work/);
	assert.equal(await h.tool("git status"), undefined);
	assert.equal(await h.tool("rm /tmp/nonexistent-safety-guard-test"), undefined);
	assert.equal(await h.tool("rm /nonexistent-safety-guard-test", "other_tool"), undefined);
	assert.equal(h.prompts, 0);
	await h.command("status");
	assert.match(h.notifications.at(-1)!, /blocked 1 command/);
	await h.emit("agent_settled");
	await h.emit("agent_settled");
	assert.equal(h.messages.length, 1);
	assert.deepEqual(h.messages[0].options, { triggerTurn: false });
	assert.doesNotMatch(h.messages[0].content, /nonexistent-safety-guard-test/);
});

test("off skips both Bash gates across runs in UI sessions only, and can be reversed", async () => {
	for (const mode of ["tui", "rpc"] as const) {
		const h = await harness(mode);
		await h.command("off");
		assert.match(h.notifications.at(-1)!, /without approval/);
		await h.command("status");
		assert.match(h.notifications.at(-1)!, /Safety mode: off/);
		for (const messageType of ["user", "custom"]) {
			await h.emit("before_agent_start", { ...h.startEvent, messageType });
			assert.match(h.statuses.at(-1)!, /Safety: off/);
			assert.match(h.startEvent.systemPromptOptions.sections.safety_guard, /mode: off/);
			assert.doesNotMatch(h.startEvent.systemPromptOptions.sections.safety_guard, /timeout|unattended/);
			assert.equal(await h.tool(), undefined);
			assert.equal(await h.tool("git push", "bash_background"), undefined);
			await h.emit("agent_settled");
		}
		assert.equal(h.prompts, 0);
		assert.equal(h.messages.length, 0);
		assert.equal(h.aborts, 0);

		await h.command("unattended");
		assert.equal((await h.tool()).block, true);
		await h.command("off");
		await h.command("interactive");
		const pending = h.tool();
		if (mode === "tui") h.component.handleInput("x");
		else h.rpcRespond(false);
		assert.match((await pending).reason, /User declined/);
		assert.equal(h.prompts, 1);
	}
});

test("off cancels rather than approves pending commands and does not survive reload", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	for (const mode of ["tui", "rpc"] as const) {
		const h = await harness(mode);
		const pending = h.tool();
		await h.command("off");
		assert.match((await pending).reason, /cancelled/);
		assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
		t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
		assert.match(h.statuses.at(-1)!, /Safety: off/);
		assert.equal(await h.tool("git push"), undefined);
		await h.emit("session_shutdown");
		const fresh = await harness(mode);
		assert.match(fresh.statuses.at(-1)!, /Safety: interactive/);
	}
});

test("off cannot disable enforcement without UI", async () => {
	for (const mode of ["print", "json"] as const) {
		const h = await harness(mode);
		await h.command("off");
		await h.emit("before_agent_start", h.startEvent);
		assert.match(h.startEvent.systemPromptOptions.sections.safety_guard, /approval unavailable/);
		assert.match((await h.tool()).reason, /approval is unavailable/);
		assert.match((await h.tool("git push", "bash_background")).reason, /approval is unavailable/);
		assert.equal(h.prompts, 0);
	}
});

test("TUI timeout denies, changes mode, and subsequent prompts are skipped", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	const result = h.tool();
	const initial = Object.freeze(h.component.render(100));
	assert.match(initial.join("\n"), /30:00.*unattended/);
	assert.strictEqual(h.component.render(100), initial);
	t.mock.timers.tick(1000);
	assert.match(h.component.render(100).join("\n"), /29:59.*unattended/);
	assert.match(initial.join("\n"), /30:00.*unattended/);
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS - 1000 - 1);
	assert.equal(h.notifications.length, 0);
	t.mock.timers.tick(1);
	assert.match((await result).reason, /timed out.*switched to unattended/);
	assert.match(h.statuses.at(-1)!, /unattended/);
	assert.equal((await h.tool("git push")).block, true);
	assert.equal(h.prompts, 1);
	assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
	const renders = h.renders;
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.equal(h.renders, renders, "countdown interval was disposed");
});

test("TUI preserves deliberate-key approval, Enter rejection, and timer cleanup", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	let finished = false;
	const result = h.tool().then((value) => { finished = true; return value; });
	h.component.handleInput("y"); // typed ahead
	t.mock.timers.tick(500);
	h.component.handleInput("\r"); // Enter never approves
	await Promise.resolve();
	assert.equal(finished, false);
	t.mock.timers.tick(400);
	h.component.handleInput("y");
	assert.equal(await result, undefined);
	const renders = h.renders;
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.equal(h.renders, renders);
	assert.equal(h.notifications.length, 0);
	assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
});

test("TUI requires a deliberate decision with xterm modifyOtherKeys and CSI-u input", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	let finished = false;
	const result = h.tool().then((value) => { finished = true; return value; });
	const shiftedYes = "\x1b[27;2;89~"; // xterm modifyOtherKeys: Shift+Y
	h.component.handleInput(shiftedYes); // Typed ahead; must not approve.
	await setImmediate();
	assert.equal(finished, false);

	t.mock.timers.tick(400);
	h.component.handleInput("\x1b[27;5;121~"); // Ctrl+Y isn't an approval.
	await setImmediate();
	assert.equal(finished, false);

	t.mock.timers.tick(400);
	h.component.handleInput(shiftedYes);
	assert.equal(await result, undefined);

	const denied = h.tool();
	t.mock.timers.tick(400);
	h.component.handleInput("\x1b[110;2u"); // CSI-u: Shift+N
	assert.match((await denied).reason, /User declined/);
});

test("TUI remains width-bounded and honors remapped scrolling/cancellation", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	const result = h.tool(`rm /nonexistent-${"wide界".repeat(200)}`);
	assert.equal(h.component.capturesViewportInput, true);
	for (const width of [1, 2, 10, 40, 80]) {
		const lines = h.component.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		assert.ok(lines.length < h.tui.terminal.rows);
	}
	const initial = Object.freeze(h.component.render(100));
	h.component.handleInput("j");
	assert.match(h.component.render(100).join("\n"), /visual lines 2-/);
	assert.match(initial.join("\n"), /visual lines 1-/);
	h.component.handleInput("]");
	assert.match(h.component.render(100).join("\n"), /visual lines 7-13 of 13/); // clamped at the last page
	h.component.handleInput("[");
	assert.match(h.component.render(100).join("\n"), /visual lines 1-/);
	h.component.handleInput("x");
	assert.match((await result).reason, /User declined/);
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.doesNotMatch(h.statuses.at(-1)!, /unattended/);
});

test("TUI rejects late y even if timer callbacks have not run", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	const result = h.tool();
	t.mock.timers.setTime(1000 + APPROVAL_TIMEOUT_MS);
	h.component.handleInput("y");
	assert.match((await result).reason, /timed out/);
});

test("RPC timeout also switches mode, and manual interactive restores prompting", async (t) => {
	const h = await harness("rpc");
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const first = h.tool();
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.match((await first).reason, /timed out/);
	assert.equal((await h.tool("git push")).block, true);
	assert.equal(h.prompts, 1);
	await h.command("interactive");
	const next = h.tool();
	h.rpcRespond(true);
	assert.equal(await next, undefined);
	assert.equal(h.prompts, 2);
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.match(h.statuses.at(-1)!, /interactive/);
});

test("RPC manual denial is not a timeout, and late approval cannot win", async (t) => {
	const h = await harness("rpc");
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const first = h.tool();
	h.rpcRespond(false);
	assert.match((await first).reason, /User declined/);
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.match(h.statuses.at(-1)!, /interactive/);
	const second = h.tool("git push");
	t.mock.timers.setTime(Date.now() + APPROVAL_TIMEOUT_MS);
	h.rpcRespond(true);
	assert.match((await second).reason, /timed out/);
});

test("abort cancels TUI and RPC prompts without changing mode", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	for (const mode of ["tui", "rpc"] as const) {
		const h = await harness(mode);
		const result = h.tool();
		h.controller.abort();
		assert.match((await result).reason, /cancelled/);
		t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
		assert.match(h.statuses.at(-1)!, /interactive/);
		assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
	}
});

test("explicit unattended mode cancels pending approval; shutdown cleans up; fresh factory resets", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	const pending = h.tool();
	await h.command("unattended");
	assert.equal((await pending).block, true);
	await h.command("interactive");
	const pendingShutdown = h.tool("git push");
	await h.emit("session_shutdown");
	assert.equal((await pendingShutdown).block, true);
	assert.equal(h.statuses.at(-1), undefined);
	const renders = h.renders;
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.equal(h.renders, renders);
	assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
	const fresh = await harness();
	assert.match(fresh.statuses.at(-1)!, /interactive/);
});

test("already-aborted prompts deny immediately without switching mode", async (t) => {
	const h = await harness();
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	h.controller.abort();
	assert.match((await h.tool()).reason, /cancelled/);
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.match(h.statuses.at(-1)!, /interactive/);
	assert.equal(h.renders, 0);
});

test("UI errors propagate fail-closed and clean up the deadline", async (t) => {
	const h = await harness("rpc");
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	h.ctx.ui.confirm = async () => { throw new Error("UI failed"); };
	await assert.rejects(h.tool(), /UI failed/); // Pi blocks tool_call handler errors.
	assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
	t.mock.timers.tick(APPROVAL_TIMEOUT_MS);
	assert.match(h.statuses.at(-1)!, /interactive/);
});

test("no-UI mode fails closed without any prompt, even with interactive selected", async () => {
	const h = await harness("print");
	await h.command("interactive");
	assert.match((await h.tool()).reason, /approval is unavailable/);
	assert.equal(h.prompts, 0);
	assert.equal(await h.tool("git status"), undefined);
	assert.match(h.startEvent.systemPromptOptions.sections.safety_guard, /approval unavailable/);
});

test("three identical unattended denials stop a retry loop; separate runs reset tracking", async () => {
	const h = await harness();
	await h.command("unattended");
	await h.tool();
	await h.tool();
	assert.equal(h.aborts, 0);
	assert.match((await h.tool()).reason, /Run stopped/);
	assert.equal(h.aborts, 1);
	await h.emit("agent_settled");
	assert.match(h.messages[0].content, /blocked 3 command/);
	await h.emit("before_agent_start", h.startEvent);
	await h.tool();
	assert.equal(h.aborts, 1);
	assert.match(h.statuses.at(-1)!, /1 blocked/);
});

test("audit write failures disable logging without changing safety decisions", async (t) => {
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const directory = await mkdtemp(join(tmpdir(), "safety-guard-extension-audit-error-"));
	const notDirectory = join(directory, "agent-file");
	await writeFile(notDirectory, "not a directory");
	process.env.PI_CODING_AGENT_DIR = notDirectory;
	t.after(async () => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(directory, { recursive: true, force: true });
	});

	const h = await harness();
	await h.command("log all");
	assert.equal(await h.tool("git status"), undefined);
	assert.match(h.notifications.at(-1)!, /audit logging disabled/i);
	assert.doesNotMatch(h.statuses.at(-1)!, /audit:/);
	await h.command("unattended");
	assert.equal((await h.tool("git push")).block, true);
});

test("audit modes capture catches or all Bash decisions without affecting guard behavior", async (t) => {
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = await mkdtemp(join(tmpdir(), "safety-guard-extension-audit-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(async () => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(agentDir, { recursive: true, force: true });
	});

	const h = await harness();
	await h.command("log catches");
	assert.match(h.statuses.at(-1)!, /audit:catches/);
	assert.match(h.notifications.at(-1)!, /Raw Bash commands/);
	assert.equal(await h.tool("git status"), undefined);
	await h.finishTool({ durationMs: 2 });
	await h.command("unattended");
	assert.equal((await h.tool("git push")).block, true);
	await h.finishTool({ isError: true });

	await h.command("off");
	assert.equal(await h.tool("git push", "bash_background"), undefined);
	await h.finishTool({ durationMs: 3 });
	await h.command("log all");
	assert.equal(await h.tool("git status"), undefined);
	await h.finishTool({ durationMs: 4 });
	await h.command("log off");
	assert.equal(await h.tool("echo not-logged"), undefined);
	await h.finishTool({ durationMs: 1 });
	await h.emit("session_shutdown");

	const logDir = join(agentDir, "logs", "safety-guard");
	const files = await readdir(logDir);
	assert.equal(files.length, 1);
	const records = (await readFile(join(logDir, files[0]), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
	const evaluations = records.filter((record) => record.event === "evaluation");
	assert.deepEqual(evaluations.map((record) => record.command), ["git push", "git push", "git status"]);
	assert.deepEqual(evaluations.map((record) => record.captureMode), ["catches", "catches", "all"]);
	assert.deepEqual(evaluations.map((record) => record.ruleId), ["git.state_change", "git.state_change", "git.read_only"]);
	assert.deepEqual(evaluations.map((record) => record.safetyMode), ["unattended", "off", "off"]);
	assert.ok(records.some((record) => record.event === "resolution" && record.outcome === "guard-off"));
	assert.ok(records.some((record) => record.event === "resolution" && record.outcome === "denied-unattended"));
	assert.ok(records.some((record) => record.event === "execution_end" && record.durationMs === 4));
	assert.ok(records.every((record) => record.command !== "echo not-logged"));
});

test("bash_background commands are scanned exactly like built-in bash", async (t) => {
	const h = await harness();
	await h.command("unattended");
	// Positive: guarded commands are denied for the background tool too.
	for (const command of ["rm -rf /nonexistent-safety-guard-test", "git push", "sudo true", "kill 1"]) {
		const result = await h.tool(command, "bash_background");
		assert.equal(result?.block, true, command);
		assert.match(result.reason, /deny-and-continue/);
	}
	// Negative: permitted commands, including long watchers and /tmp cleanup, run.
	for (const command of ["python3 scripts/qual/watch.py 42", "git status", "rm /tmp/nonexistent-safety-guard-test", "sleep 5; echo done"]) {
		assert.equal(await h.tool(command, "bash_background"), undefined, command);
	}
	// Unrelated tools with a command field are still ignored.
	assert.equal(await h.tool("rm /nonexistent-safety-guard-test", "other_tool"), undefined);
	// A malformed background input fails closed.
	const malformed = await h.emit("tool_call", { type: "tool_call", toolName: "bash_background", toolCallId: "bad", input: { command: 42 } });
	assert.equal(malformed.block, true);

	// Interactive mode prompts for background commands, with the same deliberate approval.
	await h.command("interactive");
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	const pending = h.tool("git push", "bash_background");
	assert.match(h.component.render(100).join("\n"), /git push/);
	t.mock.timers.tick(400);
	h.component.handleInput("y");
	assert.equal(await pending, undefined);
	assert.equal(h.prompts, 1);

	// No-UI mode still fails closed.
	const print = await harness("print");
	assert.match((await print.tool("git push", "bash_background")).reason, /approval is unavailable/);
});
