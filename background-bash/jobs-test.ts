/**
 * Job manager tests. Spawns real, harmless shell commands (echo/sleep) in a
 * temporary log directory.
 *
 * Run: node background-bash/jobs-test.ts
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { JobManager, type Job, MAX_TIMEOUT_SECONDS, sanitize } from "./jobs.ts";

const root = await mkdtemp(join(tmpdir(), "bg-jobs-test-"));
after(() => rm(root, { recursive: true, force: true }));

const shell = { shell: "/bin/bash", args: ["-c"] };

function makeManager(name: string) {
	const exits: Job[] = [];
	const matches: string[][] = [];
	const manager = new JobManager({
		logDir: join(root, name, "session"),
		onExit: (job) => exits.push(job),
		onMatches: (_job, lines) => matches.push(lines),
	});
	const start = (command: string, extra: Partial<Parameters<JobManager["start"]>[0]> = {}) =>
		manager.start({ command, cwd: root, env: process.env, shell, notifyOnExit: true, ...extra });
	const finished = (job: Job) => manager.whenFinished(job.id);
	return { manager, exits, matches, start, finished };
}

test("captures stdout and stderr to a private log and reports exit", async () => {
	const h = makeManager("basic");
	const job = await h.start("echo out; echo err >&2; exit 3");
	assert.equal(job.status, "running");
	assert.ok(job.pid);
	assert.equal(await h.manager.waitFor(job.id, { timeoutMs: 10_000, filter: /never/ }), "exit");
	assert.equal(job.status, "exited");
	assert.equal(job.exitCode, 3);
	assert.equal(h.exits.length, 1);
	assert.strictEqual(h.exits[0], job);
	const log = await readFile(job.logPath, "utf8");
	assert.match(log, /out/);
	assert.match(log, /err/);
	assert.equal((await stat(job.logPath)).mode & 0o777, 0o600);
	assert.equal((await stat(join(root, "basic", "session"))).mode & 0o777, 0o700);
});

test("exit callback does not require a waiter", async () => {
	const h = makeManager("unobserved");
	const job = await h.start("true");
	await h.finished(job);
	assert.deepEqual(h.exits, [job]);
});

test("read advances a cursor; since-all and filters work", async () => {
	const h = makeManager("read");
	const job = await h.start("for i in 1 2 3 4 5; do echo line$i; done; echo ERROR boom");
	await h.finished(job);
	const first = (await h.manager.read(job.id, { maxBytes: 1 << 20, maxLines: 100 }))!;
	assert.match(first.text, /line1[\s\S]*ERROR boom/);
	const second = (await h.manager.read(job.id, { maxBytes: 1 << 20, maxLines: 100 }))!;
	assert.equal(second.text, "");
	const filtered = (await h.manager.read(job.id, { fromStart: true, filter: /line[24]/, maxBytes: 1 << 20, maxLines: 100 }))!;
	assert.equal(filtered.text, "line2\nline4");
	assert.equal(filtered.matchedLines, 2);
	const limited = (await h.manager.read(job.id, { fromStart: true, filter: /line/, maxBytes: 11, maxLines: 100 }))!;
	assert.equal(limited.text, "line4\nline5");
	assert.equal(limited.matchedLines, 5);
	assert.equal(limited.omittedLines, 3);
	const tailOnly = (await h.manager.read(job.id, { fromStart: true, maxBytes: 11, maxLines: 100 }))!;
	assert.equal(tailOnly.text, "ERROR boom\n");
	assert.ok(tailOnly.skippedBytes > 0);
});

test("filtered waits and reads recover a partial line without rereading earlier complete lines", async () => {
	const { manager, start, finished } = makeManager("read-split");
	const job = await start("printf 'old\\nREA'; sleep .5; printf 'DY\\r'; sleep .3; printf '\\nlast'");
	const options = { maxBytes: 80, maxLines: 10 };
	// The newline and the partial line may arrive in separate stdout chunks.
	assert.equal(await manager.waitFor(job.id, { timeoutMs: 2000, afterOffset: Buffer.byteLength("old\nREA") - 1 }), "output");
	assert.equal((await manager.read(job.id, options))!.text, "old\nREA");
	const filter = /^READY$/;
	const afterOffset = manager.readOffset(job.id, true);
	assert.equal(afterOffset, 4);
	assert.equal((await manager.read(job.id, { ...options, filter }))!.matchedLines, 0);
	assert.equal(await manager.waitFor(job.id, { timeoutMs: 2000, filter, afterOffset }), "output");
	const matched = (await manager.read(job.id, { ...options, filter: /^(old|READY)$/ }))!;
	assert.equal(matched.text, "READY");
	assert.equal(matched.matchedLines, 1);
	await finished(job);
	const last = (await manager.read(job.id, { ...options, filter: /^(last)?$/ }))!;
	assert.equal(last.text, "last");
	assert.equal(last.matchedLines, 1, "the LF of a split CRLF is not a second line");
});

test("slow regex matches are interrupted without stopping output or consuming the read cursor", async () => {
	const { manager, start, finished } = makeManager("slow-regex");
	const pattern = /^(a+)+$/;
	const job = await start(`printf '%s\\n' '${"a".repeat(96)}!'; sleep .8; echo done`, { notifyPattern: pattern });
	const options = { maxBytes: 1024, maxLines: 10 };
	assert.equal(await manager.waitFor(job.id, { timeoutMs: 2000 }), "output");
	const slowRead = manager.read(job.id, { ...options, filter: pattern });
	const rejected = assert.rejects(slowRead, /Regular expression matching exceeded/);
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(job.status, "running");
	await rejected;
	assert.equal(manager.readOffset(job.id, true), 0);
	await finished(job);
	assert.equal(job.notifyPattern, undefined);
	assert.match(job.notifyError ?? "", /Regular expression matching exceeded/);
	assert.equal((await manager.read(job.id, { ...options, filter: /^done$/ }))!.text, "done");
});

test("notify pattern matches complete lines, including a final unterminated line", async () => {
	const h = makeManager("pattern");
	const job = await h.start("echo ok; echo 'state=failed host1'; printf 'state=failed tail'", { notifyPattern: /state=failed/ });
	await h.finished(job);
	assert.deepEqual(h.matches.flat(), ["state=failed host1", "state=failed tail"]);
	assert.equal(job.matchCount, 2);
});

test("lines split across chunks still match once", async () => {
	const h = makeManager("split");
	const job = await h.start("printf 'deploy'; sleep 0.2; printf 'ment=failed\\nnext\\n'", { notifyPattern: /deployment=failed/ });
	await h.finished(job);
	assert.deepEqual(h.matches.flat(), ["deployment=failed"]);
});

test("waitFor resolves on matching output, timeout, abort, and exit", async () => {
	const h = makeManager("wait");
	const job = await h.start("sleep 0.2; echo noise; sleep 0.2; echo READY; sleep 30");
	assert.equal(await h.manager.waitFor(job.id, { timeoutMs: 50 }), "timeout");
	assert.equal(await h.manager.waitFor(job.id, { timeoutMs: 5000, filter: /READY/ }), "output");
	const controller = new AbortController();
	const aborted = h.manager.waitFor(job.id, { timeoutMs: 5000, signal: controller.signal });
	controller.abort();
	assert.equal(await aborted, "aborted");
	const exited = h.manager.waitFor(job.id, { timeoutMs: 10_000 });
	await h.manager.kill(job.id, "model", 500);
	assert.equal(await exited, "exit");
	assert.equal(job.status, "killed");
	assert.equal(job.killedBy, "model");
});

test("kill terminates the whole process group, escalating to SIGKILL", async () => {
	const h = makeManager("kill");
	// The shell ignores SIGTERM and runs a grandchild that also ignores it.
	const job = await h.start("trap '' TERM; bash -c \"trap '' TERM; sleep 30\" & echo $! ; wait");
	await h.manager.waitFor(job.id, { timeoutMs: 5000 });
	const grandchild = Number(h.manager.tail(job.id, 100).trim());
	assert.ok(grandchild > 0);
	const started = Date.now();
	await h.manager.kill(job.id, "user", 300);
	assert.ok(Date.now() - started < 5000);
	assert.equal(job.status, "killed");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.throws(() => process.kill(grandchild, 0), "grandchild was killed");
});

test("kill still escalates when the shell closes its pipes before a descendant stops", { skip: process.platform === "win32" }, async () => {
	const h = makeManager("kill-after-close");
	// Give the child a separate readiness FD, then close it before waiting out TERM.
	const job = await h.start(`bash -c 'trap "" TERM; printf "%s\\n" "$BASHPID" >&3; exec sleep 2 3>&-' 3>&1 >/dev/null 2>&1 & wait`);
	assert.equal(await h.manager.waitFor(job.id, { timeoutMs: 2000 }), "output");
	const child = Number(h.manager.tail(job.id, 100).trim());
	assert.ok(child > 0);
	const start = Date.now();
	const first = h.manager.kill(job.id, "model", 250);
	const second = h.manager.kill(job.id, "user", 1);
	await Promise.all([first, second]);
	assert.ok(Date.now() - start >= 240, "the shell close must not cancel escalation");
	assert.equal(job.status, "killed");
	assert.equal(job.killedBy, "model");
	await new Promise((resolve) => setTimeout(resolve, 75));
	if (process.platform === "linux") {
		const status = await readFile(`/proc/${child}/stat`, "utf8").catch((error) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		assert.ok(!status || status.slice(status.lastIndexOf(") ") + 2)[0] === "Z", "the descendant is gone or waiting to be reaped");
	} else {
		assert.throws(() => process.kill(child, 0), "the descendant was killed");
	}
});

test("a normal exit leaves detached group members running and reports them", { skip: process.platform === "win32" }, async () => {
	const h = makeManager("left-running");
	const job = await h.start("nohup sleep 30 >/dev/null 2>&1 & echo $!");
	await h.finished(job);
	const daemon = Number(h.manager.tail(job.id, 100).trim());
	assert.ok(daemon > 0);
	try {
		assert.equal(job.status, "exited");
		assert.equal(job.exitCode, 0);
		assert.equal(job.leftRunning, true);
		assert.deepEqual(h.exits, [job]);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(process.kill(daemon, 0), true, "the nohup'd process survives the job");
	} finally {
		try { process.kill(-job.pid!, "SIGKILL"); } catch { /* already gone */ }
	}
});

test("jobs without surviving group members do not report any", async () => {
	const h = makeManager("none-left");
	const job = await h.start("sleep 0.1 & wait; echo done");
	await h.finished(job);
	assert.equal(job.status, "exited");
	assert.equal(job.leftRunning, undefined);
});

test("timeout kills the job and marks it timed out", async () => {
	const h = makeManager("timeout");
	const job = await h.start("sleep 30", { timeoutSeconds: 1 });
	await h.finished(job);
	assert.equal(job.status, "timed_out");
	assert.equal(h.exits.length, 1);
});

test("rejects an overflowing timeout before creating a job and accepts the maximum", async () => {
	const h = makeManager("timeout-limit");
	await assert.rejects(() => h.start("true", { timeoutSeconds: MAX_TIMEOUT_SECONDS + 1 }), /timeout_seconds/);
	assert.deepEqual(h.manager.list(), []);
	const job = await h.start("true", { timeoutSeconds: MAX_TIMEOUT_SECONDS });
	await h.finished(job);
	assert.equal(job.status, "exited");
	assert.equal(job.exitCode, 0);
});

test("spawn failures are reported as failed", async () => {
	const h = makeManager("fail");
	const job = await h.manager.start({ command: "true", cwd: join(root, "does-not-exist"), env: process.env, shell, notifyOnExit: true });
	assert.equal(job.status, "failed", "start waits for the spawn error");
	assert.match(job.error ?? "", /ENOENT/);
	await h.manager.whenFinished(job.id);
});

test("shutdown kills running jobs without exit callbacks", async () => {
	const h = makeManager("shutdown");
	const job = await h.start("sleep 30");
	await h.manager.shutdown(500);
	assert.equal(job.status, "killed");
	assert.equal(job.killedBy, "shutdown");
	assert.equal(h.exits.length, 0);
	await assert.rejects(() => h.start("true"), /shut down/);
});

test("running-job limit is enforced", async () => {
	const exits: Job[] = [];
	const manager = new JobManager({ logDir: join(root, "limit", "s"), maxRunning: 1, onExit: (job) => exits.push(job) });
	const job = await manager.start({ command: "sleep 30", cwd: root, env: process.env, shell, notifyOnExit: true });
	await assert.rejects(() => manager.start({ command: "true", cwd: root, env: process.env, shell, notifyOnExit: true }), /Too many/);
	await manager.shutdown(500);
	assert.equal(job.status, "killed");
});

test("log creation retries IDs already on disk without touching the old log", async (t) => {
	const h = makeManager("collision");
	await mkdir(h.manager.logDir, { recursive: true });
	const oldLog = join(h.manager.logDir, "bg-000001.log");
	await writeFile(oldLog, "previous run\n");
	const ids = ["000001", "000002"];
	const random = t.mock.method(crypto, "randomBytes", () => {
		const hex = ids.shift();
		assert.ok(hex, "unexpected ID retry");
		return Buffer.from(hex, "hex");
	});
	syncBuiltinESMExports();
	let job: Job;
	try {
		job = await h.start("echo new run");
	} finally {
		random.mock.restore();
		syncBuiltinESMExports();
	}
	await h.finished(job);
	assert.equal(job.id, "bg-000002");
	assert.equal(await readFile(oldLog, "utf8"), "previous run\n");
	assert.equal(await readFile(job.logPath, "utf8"), "new run\n");
});

test("sanitize normalizes carriage returns and strips control characters", () => {
	assert.equal(sanitize("a\r\nb\rc\x1b[31md\x07"), "a\nb\nc[31md");
});
