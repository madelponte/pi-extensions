/**
 * Integration tests using the installed Pi loader with a mocked context.
 * Runs harmless shell commands (echo/sleep); no sessions, models, or MCP servers.
 *
 * Run: node background-bash/extension-test.ts /path/to/@earendil-works/pi-coding-agent
 */
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { MAX_TIMEOUT_SECONDS } from "./jobs.ts";

const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("Pass the installed @earendil-works/pi-coding-agent package directory as the first argument.");
const { loadExtensions } = await import(pathToFileURL(resolve(packageRoot, "dist/core/extensions/loader.js")).href);
const { initTheme } = await import(pathToFileURL(resolve(packageRoot, "dist/modes/interactive/theme/theme.js")).href);
initTheme("dark", false);

type Sent = { message: { customType: string; content: string; details: any }; options: { triggerTurn: boolean; deliverAs: string } };
type ToolResult = { content: { type: string; text: string }[]; details: any };

let sessionCounter = 0;
const logRoot = join(tmpdir(), `pi-background-bash-${process.getuid?.() ?? "user"}`);
const sessionDirs: string[] = [];
after(() => { for (const dir of sessionDirs) rmSync(dir, { recursive: true, force: true }); });

async function harness(mode: "tui" | "rpc" | "print" = "tui") {
	const loaded = await loadExtensions([join(import.meta.dirname, "index.ts")], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const extension = loaded.extensions[0];
	const sent: Sent[] = [];
	const selects: { title: string; options: string[] }[] = [];
	let selectAnswers: (string | undefined | ((options: string[]) => string | undefined))[] = [];
	const selectHandler = async (title: string, options: string[]) => {
		selects.push({ title, options });
		const answer = selectAnswers.shift();
		return typeof answer === "function" ? answer(options) : answer;
	};
	const notifications: string[] = [];
	const statuses: (string | undefined)[] = [];
	loaded.runtime.sendMessage = (message: Sent["message"], options: Sent["options"]) => sent.push({ message, options });
	loaded.runtime.getSettings = () => ({});
	const sessionId = `bg-test-${process.pid}-${++sessionCounter}`;
	sessionDirs.push(join(logRoot, sessionId));
	const ctx = {
		mode, hasUI: mode !== "print", cwd: process.cwd(),
		model: { provider: "test", id: "model" }, thinkingLevel: "off",
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
		ui: {
			setStatus: (_key: string, value: string | undefined) => statuses.push(value),
			notify: (value: string) => notifications.push(value),
			select: async (title: string, options: string[]) => selectHandler(title, options),
			theme: { fg: (_color: string, value: string) => value },
		},
	};
	async function emit(name: string, event: Record<string, unknown> = {}) {
		for (const handler of extension.handlers.get(name) ?? []) await handler(event, ctx);
	}
	async function call(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
		return extension.tools.get(name).definition.execute(`call-${name}`, params, signal, undefined, ctx);
	}
	async function waitForSent(count: number, timeoutMs = 10_000) {
		const deadline = Date.now() + timeoutMs;
		while (sent.length < count) {
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} message(s); got ${sent.length}`);
			await sleep(25);
		}
	}
	const jobId = (result: ToolResult) => /Started background job (bg-[0-9a-f]+)/.exec(result.content[0].text)![1];
	await emit("session_start", { reason: "startup" });
	const jobsCommand = (args: string, answers: typeof selectAnswers = []) => {
		selectAnswers = answers;
		return extension.commands.get("jobs").handler(args, ctx);
	};
	return { extension, ctx, emit, call, sent, notifications, statuses, selects, jobsCommand, waitForSent, jobId };
}

const text = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

test("registers tools, renderer, and command", async () => {
	const h = await harness();
	for (const name of ["bash_background", "bash_output", "bash_kill", "bash_jobs"]) assert.ok(h.extension.tools.get(name), name);
	assert.ok(h.extension.commands.get("jobs"));
	assert.ok(h.extension.messageRenderers.get("background-job"));
	await h.emit("session_shutdown", { reason: "quit" });
});

test("exit notification triggers a turn with status and output tail", async () => {
	const h = await harness();
	const started = await h.call("bash_background", { command: "echo hello; echo $PI_SESSION_ID; exit 2", description: "greeter" });
	const id = h.jobId(started);
	assert.match(text(started), /You will be notified/);
	await h.waitForSent(1);
	const [{ message, options }] = h.sent;
	assert.equal(message.customType, "background-job");
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
	assert.match(message.content, new RegExp(`${id} \\(greeter\\) exited with code 2`));
	assert.match(message.content, /hello/);
	assert.match(message.content, /bg-test-/, "PI_SESSION_ID is exposed");
	assert.equal(message.details.kind, "exit");
	assert.equal(message.details.job.exitCode, 2);
	JSON.parse(JSON.stringify(message.details)); // JSON-compatible
	await h.emit("session_shutdown", { reason: "quit" });
});

test("exit notification reports untracked processes the job left running", { skip: process.platform === "win32" }, async () => {
	const h = await harness();
	await h.call("bash_background", { command: "nohup sleep 30 >/dev/null 2>&1 & echo started" });
	await h.waitForSent(1);
	const { message } = h.sent[0];
	const pid = message.details.job.pid;
	try {
		assert.match(message.content, /exited with code 0/);
		assert.match(message.content, new RegExp(`still running when it ended \\(process group ${pid}\\)`));
		assert.equal(message.details.job.leftRunning, true);
		await h.emit("session_shutdown", { reason: "quit" });
		assert.equal(process.kill(-pid, 0), true, "shutdown does not signal a finished job's group");
	} finally {
		try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
	}
});

test("asynchronous launch failures are tool errors, not start or exit notices", async () => {
	const h = await harness();
	try {
		h.ctx.cwd = join(logRoot, h.ctx.sessionManager.getSessionId(), "missing-cwd");
		for (const notify_on_exit of [true, false]) {
			await assert.rejects(h.call("bash_background", { command: "true", notify_on_exit }), /Failed to start background job:.*ENOENT/);
		}
		assert.deepEqual(h.sent, []);
		const jobs = await h.call("bash_jobs", {});
		assert.deepEqual(jobs.details.jobs.map((job: { status: string }) => job.status), ["failed", "failed"]);
	} finally {
		await h.emit("session_shutdown", { reason: "quit" });
	}
});

test("notify_pattern delivers batched matching lines while running", async () => {
	const h = await harness();
	const started = await h.call("bash_background", {
		command: "echo '== deployment=running'; echo 'host failed: disk'; echo 'other'; echo 'host failed: net'; sleep 30",
		notify_pattern: "failed",
	});
	await h.waitForSent(1);
	const { message, options } = h.sent[0];
	assert.equal(message.details.kind, "match");
	assert.deepEqual(message.details.lines, ["host failed: disk", "host failed: net"]);
	assert.match(message.content, /still running/);
	assert.equal(options.triggerTurn, true);
	const killed = await h.call("bash_kill", { job_id: h.jobId(started) });
	assert.match(text(killed), /Stopped/);
	await sleep(100);
	assert.equal(h.sent.length, 1, "model-initiated kill sends no exit notification");
	await h.emit("session_shutdown", { reason: "quit" });
});

test("match previews are byte-bounded in both running and exit notices", async () => {
	const h = await harness();
	try {
		const print = `node -e 'process.stdout.write(("MATCH " + "界".repeat(2500) + "\\n").repeat(3))'`;
		for (const [index, kind] of ["match", "exit"].entries()) {
			const command = kind === "match" ? `${print}; exec sleep 30` : print;
			const result = await h.call("bash_background", { command, notify_pattern: "^MATCH" });
			await h.waitForSent(index + 1);
			const { message } = h.sent[index];
			assert.equal(message.details.kind, kind);
			assert.equal(message.details.droppedLines, 2);
			assert.equal(message.details.lines.length, 1);
			assert.ok(Buffer.byteLength(message.details.lines.join("\n")) <= 4096);
			assert.match(message.details.lines[0], /^界+$/u, "the partial line preserves UTF-8 boundaries");
			assert.match(message.content, /matching line truncated/);
			assert.ok(Buffer.byteLength(message.content) < 9 * 1024);
			const log = await readFile(result.details.job.logPath, "utf8");
			assert.equal(log, `MATCH ${"界".repeat(2500)}\n`.repeat(3));
			if (kind === "match") await h.call("bash_kill", { job_id: h.jobId(result) });
		}
	} finally {
		await h.emit("session_shutdown", { reason: "quit" });
	}
});

test("pending matches are sent at exit even with exit notifications disabled", async () => {
	const h = await harness();
	try {
		await h.call("bash_background", { command: "printf READY", notify_pattern: "^READY$", notify_on_exit: false });
		await h.waitForSent(1);
		assert.equal(h.sent.length, 1);
		const [{ message, options }] = h.sent;
		assert.equal(message.details.kind, "match");
		assert.deepEqual(message.details.lines, ["READY"]);
		assert.equal(message.details.job.status, "exited");
		assert.equal(options.triggerTurn, true);
		assert.match(message.content, /before it finished/);
	} finally {
		await h.emit("session_shutdown", { reason: "quit" });
	}
});

test("an observed exit still delivers independent pattern matches", async () => {
	const h = await harness();
	try {
		const id = h.jobId(await h.call("bash_background", { command: "echo READY; sleep .4", notify_pattern: "^READY$" }));
		const result = await h.call("bash_output", { job_id: id, filter: "never", wait_seconds: 5 });
		assert.match(text(result), /exited with code 0/);
		await h.waitForSent(1);
		assert.deepEqual(h.sent.map(({ message }) => message.details.kind), ["match"]);
		assert.deepEqual(h.sent[0].message.details.lines, ["READY"]);
	} finally {
		await h.emit("session_shutdown", { reason: "quit" });
	}
});

test("bash_output waits with a filter after reading part of a line", async () => {
	const h = await harness();
	try {
		const id = h.jobId(await h.call("bash_background", { command: "printf REA; sleep .5; printf 'DY\\n'; sleep .25", notify_on_exit: false }));
		const first = await h.call("bash_output", { job_id: id, wait_seconds: 5 });
		assert.match(text(first), /\nREA\n/);
		const second = await h.call("bash_output", { job_id: id, filter: "^READY$", wait_seconds: 5 });
		assert.match(text(second), /1 line\(s\) matching/);
		assert.match(text(second), /\nREADY\n/);
	} finally {
		await h.emit("session_shutdown", { reason: "quit" });
	}
});

test("bash_output reads new output, filters, and waits; observed exits are not re-notified", async () => {
	const h = await harness();
	const id = h.jobId(await h.call("bash_background", { command: "echo one; echo two; sleep 0.3; echo three; echo DONE" }));
	const waited = await h.call("bash_output", { job_id: id, filter: "DONE", wait_seconds: 10 });
	assert.match(text(waited), /DONE/);
	const finished = await h.call("bash_output", { job_id: id, since: "all", wait_seconds: 10 });
	assert.match(text(finished), /exited with code 0/);
	assert.match(text(finished), /one\ntwo\nthree\nDONE/);
	const filtered = await h.call("bash_output", { job_id: id, since: "all", filter: "^t" });
	assert.match(text(filtered), /2 line\(s\) matching/);
	assert.match(text(filtered), /two\nthree/);
	const empty = await h.call("bash_output", { job_id: id });
	assert.match(text(empty), /no new output/);
	await h.emit("session_shutdown", { reason: "quit" });
});

test("a bash_output wait that observes the exit suppresses the exit notification", async () => {
	const h = await harness();
	const id = h.jobId(await h.call("bash_background", { command: "sleep 0.3; echo bye" }));
	const result = await h.call("bash_output", { job_id: id, filter: "never", wait_seconds: 10 });
	assert.match(text(result), /exited with code 0/);
	await sleep(200);
	assert.equal(h.sent.length, 0);
	await h.emit("session_shutdown", { reason: "quit" });
});

test("an exit notification still fires when a filtered wait fails", async () => {
	const h = await harness();
	try {
		const id = h.jobId(await h.call("bash_background", {
			command: `sleep .15; printf '%s\\n' '${"a".repeat(96)}!'; exit 7`,
		}));
		await assert.rejects(h.call("bash_output", { job_id: id, filter: "^(a+)+$", wait_seconds: 5 }), /Regular expression matching exceeded/);
		await h.waitForSent(1, 1000);
		assert.deepEqual(h.sent.map(({ message }) => [message.details.kind, message.details.job.exitCode]), [["exit", 7]]);
		assert.equal(h.sent[0].options.triggerTurn, true);
	} finally {
		await h.emit("session_shutdown", { reason: "quit" });
	}
});

test("bash_output wait honors timeout and abort", async () => {
	const h = await harness();
	const id = h.jobId(await h.call("bash_background", { command: "sleep 30", notify_on_exit: false }));
	const timed = await h.call("bash_output", { job_id: id, wait_seconds: 1 });
	assert.match(text(timed), /No output within 1s/);
	const controller = new AbortController();
	const pending = h.call("bash_output", { job_id: id, wait_seconds: 60 }, controller.signal);
	controller.abort();
	assert.match(text(await pending), /Wait aborted/);
	await h.emit("session_shutdown", { reason: "quit" });
});

test("user kills via /jobs report without triggering a turn", async () => {
	const h = await harness();
	const id = h.jobId(await h.call("bash_background", { command: "sleep 30" }));
	await h.extension.commands.get("jobs").handler(`kill ${id}`, h.ctx);
	await h.waitForSent(1);
	assert.equal(h.sent[0].options.triggerTurn, false);
	assert.match(h.sent[0].message.content, /killed \(user\)/);
	await h.emit("session_shutdown", { reason: "quit" });
});

test("timeouts notify and wake the model", async () => {
	const h = await harness();
	await h.call("bash_background", { command: "sleep 30", timeout_seconds: 1 });
	await h.waitForSent(1);
	assert.match(h.sent[0].message.content, /killed after timeout/);
	assert.equal(h.sent[0].options.triggerTurn, true);
	await h.emit("session_shutdown", { reason: "quit" });
});

test("ending a turn leaves jobs running; session shutdown kills them silently", async () => {
	const h = await harness();
	const id = h.jobId(await h.call("bash_background", { command: "sleep 30" }));
	await h.emit("agent_settled", {});
	const listed = await h.call("bash_jobs", {});
	assert.match(text(listed), new RegExp(`${id}.*running`));
	assert.equal(h.statuses.at(-1), "⏵ 1 background shell running · /jobs");
	const second = h.jobId(await h.call("bash_background", { command: "sleep 30" }));
	assert.equal(h.statuses.at(-1), "⏵ 2 background shells running · /jobs");
	await h.call("bash_kill", { job_id: second });
	assert.equal(h.statuses.at(-1), "⏵ 1 background shell running · /jobs");
	const job = listed.details.jobs[0];
	await h.emit("session_shutdown", { reason: "quit" });
	assert.equal(h.sent.length, 0);
	assert.equal(h.statuses.at(-1), undefined);
	assert.throws(() => process.kill(job.pid, 0), "process was killed");
	assert.ok(existsSync(job.logPath), "log is kept");
});

test("invalid input and non-UI modes fail clearly", async () => {
	const h = await harness();
	await assert.rejects(h.call("bash_background", { command: "true", notify_pattern: "(" }), /Invalid notify_pattern/);
	assert.equal(h.extension.tools.get("bash_background").definition.parameters.properties.timeout_seconds.maximum, MAX_TIMEOUT_SECONDS);
	await assert.rejects(h.call("bash_background", { command: "true", timeout_seconds: MAX_TIMEOUT_SECONDS + 1 }), /timeout_seconds/);
	await assert.rejects(h.call("bash_output", { job_id: "bg-nope" }), /Unknown background job/);
	await h.emit("session_shutdown", { reason: "quit" });
	const print = await harness("print");
	await assert.rejects(print.call("bash_background", { command: "true" }), /non-interactive/);
	await print.emit("session_shutdown", { reason: "quit" });
});

test("message renderer stays width-bounded when collapsed and expanded", async () => {
	const h = await harness();
	await h.call("bash_background", { command: `echo ${"wide界".repeat(100)}; exit 1` });
	await h.waitForSent(1);
	const { visibleWidth } = await import(pathToFileURL(resolve(packageRoot, "node_modules/@earendil-works/pi-tui/dist/index.js")).href);
	const { theme } = await import(pathToFileURL(resolve(packageRoot, "dist/modes/interactive/theme/theme.js")).href);
	const renderer = h.extension.messageRenderers.get("background-job");
	for (const expanded of [false, true]) {
		const component = renderer(h.sent[0].message, { expanded, outputPad: 1, keyHint: (_k: string, d: string) => d, keyText: () => "" }, theme);
		for (const width of [10, 40, 120]) {
			for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width, `width ${width}`);
		}
	}
	await h.emit("session_shutdown", { reason: "quit" });
});

test("an unfiltered bash_output read consumes pending pattern matches", async () => {
	const h = await harness();
	const id = h.jobId(await h.call("bash_background", { command: "echo 'ERROR one'; sleep 30", notify_pattern: "ERROR" }));
	const read = await h.call("bash_output", { job_id: id, wait_seconds: 5 });
	assert.match(text(read), /ERROR one/);
	await sleep(2500);
	assert.equal(h.sent.length, 0);
	await h.call("bash_kill", { job_id: id });
	await h.emit("session_shutdown", { reason: "quit" });
});

test("/jobs shows the commands of running and finished background shells", async () => {
	const h = await harness();
	const done = h.jobId(await h.call("bash_background", { command: "echo finished", description: "quick one", notify_on_exit: false }));
	await sleep(300);
	const running = h.jobId(await h.call("bash_background", { command: "sleep 30\necho second line", description: "long one", notify_pattern: "ERR" }));

	await h.jobsCommand("list");
	const listed = h.notifications.at(-1)!;
	assert.match(listed, new RegExp(`${running} — long one`));
	assert.match(listed, /Command:\n  sleep 30\n  echo second line/);
	assert.match(listed, /Wake pattern: \/ERR\//);
	assert.match(listed, /Log: \/.*\.log/);
	assert.doesNotMatch(listed, new RegExp(done), "finished jobs are omitted by default");

	await h.jobsCommand("list all");
	assert.match(h.notifications.at(-1)!, new RegExp(`${done} — quick one[\\s\\S]*exited with code 0[\\s\\S]*  echo finished`));

	await h.jobsCommand(`show ${done}`);
	assert.match(h.notifications.at(-1)!, /Command:\n  echo finished/);

	// The picker lists running jobs first, with their full (one-line) commands.
	await h.jobsCommand("", [(options) => options[0], "Show details"]);
	const picker = h.selects.at(-2)!;
	assert.equal(picker.title, "Background shells");
	assert.match(picker.options[0], new RegExp(`^● ${running} \\[running \\d+s\\] sleep 30 ⏎ echo second line  # long one$`));
	assert.match(picker.options[1], new RegExp(`^○ ${done} \\[exited with code 0\\] echo finished  # quick one$`));
	assert.deepEqual(h.selects.at(-1)!.options, ["Show details", "Show recent output", "Kill job", "Back"]);
	assert.match(h.notifications.at(-1)!, /Command:\n  sleep 30/);

	// Picker kill and argument completions.
	const completions = h.extension.commands.get("jobs").getArgumentCompletions("") .map((item: { value: string }) => item.value);
	assert.ok(completions.includes(`show ${done}`) && completions.includes(`kill ${running}`) && !completions.includes(`kill ${done}`));
	await h.jobsCommand("", [(options) => options[0], "Kill job"]);
	assert.match(h.notifications.at(-1)!, /killed \(user\)/);
	await h.jobsCommand("list");
	assert.match(h.notifications.at(-1)!, /No background shells are running/);
	await h.jobsCommand("bogus");
	assert.match(h.notifications.at(-1)!, /Usage: \/jobs/);
	await h.emit("session_shutdown", { reason: "quit" });
});
