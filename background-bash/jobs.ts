/**
 * Background job manager: spawns shell commands in their own process group,
 * streams output to a per-job log file, matches complete lines against an
 * optional wake-up pattern, and supports waiting, reading, and killing.
 *
 * Dependency-free (Node built-ins only) so it can be tested without Pi.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { RegexMatcher } from "./regex.ts";

export type JobStatus = "running" | "exited" | "killed" | "timed_out" | "failed";
export type KillSource = "model" | "user" | "timeout" | "shutdown";

/** Per-job log cap; output beyond it is dropped (pattern matching continues). */
export const MAX_LOG_BYTES = 64 * 1024 * 1024;
/** Longest line kept for pattern matching; longer lines are cut. */
export const MAX_LINE_CHARS = 8 * 1024;
/** Delay between SIGTERM and SIGKILL when stopping a job. */
export const KILL_GRACE_MS = 5000;
/** How long to wait for stdio to close after the shell exits. */
const CLOSE_GRACE_MS = 2000;
const READ_CHUNK_BYTES = 64 * 1024;
/** Node schedules larger timer delays at 1 ms rather than at the requested delay. */
export const MAX_TIMEOUT_SECONDS = Math.floor(0x7fffffff / 1000);

export interface ShellSpec {
	shell: string;
	args: string[];
	commandTransport?: "argv" | "stdin" | "env";
	/** Environment variable used when commandTransport is "env". */
	commandEnvVar?: string;
}

export interface StartOptions {
	command: string;
	commandPrefix?: string;
	description?: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	shell: ShellSpec;
	timeoutSeconds?: number;
	notifyPattern?: RegExp;
	notifyOnExit: boolean;
}

export interface Job {
	id: string;
	command: string;
	description?: string;
	cwd: string;
	pid?: number;
	logPath: string;
	startedAt: number;
	endedAt?: number;
	status: JobStatus;
	exitCode?: number | null;
	signal?: string | null;
	error?: string;
	/** Bytes written to the log (excluding bytes dropped past the cap). */
	bytes: number;
	/** Bytes produced in total, including any past the cap. */
	totalBytes: number;
	/** Read cursor for "new output" reads by the model. */
	readOffset: number;
	notifyPattern?: RegExp;
	notifyOnExit: boolean;
	timeoutSeconds?: number;
	matchCount: number;
	notifyError?: string;
	killedBy?: KillSource;
	/** Members of the job's process group were still running when it ended on its own; they are not tracked. */
	leftRunning?: boolean;
}

export interface OutputRead {
	text: string;
	/** Bytes of the requested range that were skipped to keep the read bounded. */
	skippedBytes: number;
	matchedLines?: number;
	omittedLines?: number;
	fromOffset: number;
	toOffset: number;
}

export interface JobManagerOptions {
	logDir: string;
	maxRunning?: number;
	/** Called once per finished job. */
	onExit?: (job: Job) => void;
	/** Called with a batch of complete lines matching the job's notify pattern. */
	onMatches?: (job: Job, lines: string[], through: number) => void;
	onMatchError?: (job: Job) => void;
	/** Called whenever the set or state of jobs changes. */
	onChange?: () => void;
}

interface Internal {
	child?: ChildProcess;
	fd?: number;
	lines: OutputLines;
	matcher?: RegexMatcher;
	matching?: Promise<void>;
	completeOffset: number;
	readLineOffset: number;
	outputListeners: Set<() => void>;
	outputClosed?: boolean;
	finalizing?: boolean;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	killTimer?: ReturnType<typeof setTimeout>;
	closeTimer?: ReturnType<typeof setTimeout>;
	finished: Promise<void>;
	resolveFinished: () => void;
}

/** Normalize terminal output into plain lines: CRLF/CR to LF, drop control characters. */
export function sanitize(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFF9-\uFFFB]/g, "");
}

/** Use the same line boundaries and size limit for live notifications and log scans. */
class OutputLines {
	private readonly decoder = new StringDecoder("utf8");
	private partial = "";
	private afterCR: boolean;

	constructor(afterCR = false) {
		this.afterCR = afterCR;
	}

	push(chunk?: Buffer): string[] {
		let text = chunk ? this.decoder.write(chunk) : this.decoder.end();
		if (text.length > 0) {
			const skipLF = this.afterCR && text.startsWith("\n");
			this.afterCR = text.endsWith("\r");
			if (skipLF) text = text.slice(1);
		}
		const lines = (this.partial + sanitize(text)).split("\n");
		const last = lines.pop()!;
		this.partial = chunk ? last.slice(0, MAX_LINE_CHARS) : "";
		if (!chunk && last) lines.push(last);
		return lines.map((line) => line.slice(0, MAX_LINE_CHARS));
	}
}

/** Create a directory owned by the current user with 0700 permissions; refuse symlinks and foreign owners. */
export function ensurePrivateDir(path: string) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Log directory ${path} is not a real directory.`);
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error(`Log directory ${path} is owned by another user.`);
	}
	if ((stat.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
}

export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h) return `${h}h ${m}m ${s}s`;
	if (m) return `${m}m ${s}s`;
	return `${s}s`;
}

export function describeStatus(job: Job): string {
	switch (job.status) {
		case "running": return "running";
		case "exited": return `exited with code ${job.exitCode}`;
		case "timed_out": return "killed after timeout";
		case "killed": return `killed${job.killedBy ? ` (${job.killedBy})` : ""}`;
		case "failed": return `failed to start${job.error ? `: ${job.error}` : ""}`;
	}
}

export class JobManager {
	readonly logDir: string;
	private readonly jobs = new Map<string, Job>();
	private readonly internals = new Map<string, Internal>();
	private readonly options: JobManagerOptions;
	private stopped = false;

	constructor(options: JobManagerOptions) {
		this.options = options;
		this.logDir = options.logDir;
	}

	list(): Job[] {
		return [...this.jobs.values()];
	}

	get(id: string): Job | undefined {
		return this.jobs.get(id);
	}

	running(): Job[] {
		return this.list().filter((job) => job.status === "running");
	}

	/** Wait for the spawn outcome, not for the command to finish. */
	async start(options: StartOptions): Promise<Job> {
		if (this.stopped) throw new Error("Background job manager is shut down.");
		const timeout = options.timeoutSeconds;
		if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_SECONDS)) {
			throw new Error(`timeout_seconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}.`);
		}
		const maxRunning = this.options.maxRunning ?? 16;
		if (this.running().length >= maxRunning) {
			throw new Error(`Too many running background jobs (limit ${maxRunning}). Kill or wait for one first.`);
		}
		ensurePrivateDir(dirname(this.logDir));
		ensurePrivateDir(this.logDir);

		let id: string;
		let logPath: string;
		let fd: number;
		for (;;) {
			id = `bg-${randomBytes(3).toString("hex")}`;
			if (this.jobs.has(id)) continue;
			logPath = join(this.logDir, `${id}.log`);
			try {
				// A previous runtime may have left a log with this ID.
				fd = openSync(logPath, "wx", 0o600);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}

		let resolveFinished!: () => void;
		const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });
		const job: Job = {
			id,
			command: options.command,
			description: options.description,
			cwd: options.cwd,
			logPath,
			startedAt: Date.now(),
			status: "running",
			bytes: 0,
			totalBytes: 0,
			readOffset: 0,
			notifyPattern: options.notifyPattern,
			notifyOnExit: options.notifyOnExit,
			timeoutSeconds: options.timeoutSeconds,
			matchCount: 0,
		};
		const internal: Internal = {
			fd,
			lines: new OutputLines(),
			completeOffset: 0,
			readLineOffset: 0,
			outputListeners: new Set(),
			finished,
			resolveFinished,
		};
		this.jobs.set(id, job);
		this.internals.set(id, internal);

		const transport = options.shell.commandTransport ?? "argv";
		const envVar = options.shell.commandEnvVar ?? "PI_BASH_COMMAND";
		const command = options.commandPrefix ? `${options.commandPrefix}\n${options.command}` : options.command;
		let child: ChildProcess;
		try {
			child = spawn(
				options.shell.shell,
				transport === "argv" ? [...options.shell.args, command] : options.shell.args,
				{
					cwd: options.cwd,
					detached: process.platform !== "win32",
					env: transport === "env" ? { ...options.env, [envVar]: command } : options.env,
					stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
		} catch (error) {
			this.fail(job, internal, error);
			return job;
		}
		internal.child = child;
		job.pid = child.pid;
		const spawned = new Promise<void>((resolve) => {
			child.once("spawn", resolve);
			child.on("error", (error) => {
				if (job.pid !== undefined) return;
				// Mark startup failures before a subsequent `close` can finalize the job.
				child.removeListener("spawn", resolve);
				this.fail(job, internal, error);
				resolve();
			});
		});

		if (transport === "stdin") {
			child.stdin?.on("error", () => { /* a failed or early-exiting shell may close the pipe */ });
			child.stdin?.end(command);
		}
		child.stdout?.on("data", (chunk: Buffer) => this.onData(job, internal, chunk));
		child.stderr?.on("data", (chunk: Buffer) => this.onData(job, internal, chunk));
		child.once("exit", (code, signal) => {
			job.exitCode = code;
			job.signal = signal;
			// Detached descendants can hold stdio open; don't wait on them forever.
			if (!internal.outputClosed) this.scheduleOutputClose(job, internal);
		});
		child.once("close", (code, signal) => {
			if (job.exitCode === undefined) job.exitCode = code;
			if (job.signal === undefined) job.signal = signal;
			this.closeOutput(job, internal);
		});

		if (timeout !== undefined) {
			internal.timeoutTimer = setTimeout(() => void this.kill(job.id, "timeout"), timeout * 1000);
			internal.timeoutTimer.unref?.();
		}
		await spawned;
		if (job.status !== "failed") this.options.onChange?.();
		return job;
	}

	private fail(job: Job, internal: Internal, error: unknown) {
		if (job.status !== "running") return;
		job.error = error instanceof Error ? error.message : String(error);
		job.status = "failed";
		this.closeOutput(job, internal);
	}

	private onData(job: Job, internal: Internal, chunk: Buffer) {
		if (internal.outputClosed) return;
		job.totalBytes += chunk.length;
		if (internal.fd !== undefined && job.bytes < MAX_LOG_BYTES) {
			const slice = chunk.subarray(0, MAX_LOG_BYTES - job.bytes);
			try {
				this.appendLog(job, internal, slice);
				if (job.bytes >= MAX_LOG_BYTES) {
					this.appendLog(job, internal, Buffer.from(`\n[background-bash: log cap of ${MAX_LOG_BYTES} bytes reached; further output discarded]\n`));
				}
			} catch {
				// Disk full or similar: stop logging but keep the job running.
				this.closeLog(internal);
			}
			for (const wake of internal.outputListeners) wake();
		}
		if (job.notifyPattern) this.queueMatches(job, internal, internal.lines.push(chunk));
	}

	private appendLog(job: Job, internal: Internal, chunk: Buffer) {
		const written = writeSync(internal.fd!, chunk);
		const data = chunk.subarray(0, written);
		const boundary = Math.max(data.lastIndexOf(0x0a), data.lastIndexOf(0x0d));
		if (boundary !== -1) internal.completeOffset = job.bytes + boundary + 1;
		job.bytes += written;
		if (written !== chunk.length) this.closeLog(internal);
	}

	private queueMatches(job: Job, internal: Internal, lines: string[]) {
		if (!lines.length || !job.notifyPattern || this.stopped) return;
		const through = job.totalBytes;
		// Backpressure keeps fast producers from queueing an unbounded number of regex requests.
		internal.child?.stdout?.pause();
		internal.child?.stderr?.pause();
		const pending = (internal.matching ?? Promise.resolve()).then(async () => {
			if (!job.notifyPattern || this.stopped) return;
			let indices: number[];
			try {
				internal.matcher ??= new RegexMatcher(job.notifyPattern);
				indices = await internal.matcher.match(lines);
			} catch (error) {
				job.notifyPattern = undefined;
				if (this.stopped) return;
				job.notifyError = error instanceof Error ? error.message : String(error);
				this.options.onMatchError?.(job);
				return;
			}
			if (!job.notifyPattern || this.stopped || !indices.length) return;
			job.matchCount += indices.length;
			this.options.onMatches?.(job, indices.map((index) => lines[index]), through);
		});
		internal.matching = pending;
		void pending.finally(() => {
			if (internal.matching !== pending) return;
			internal.matching = undefined;
			if (!internal.outputClosed) {
				internal.child?.stdout?.resume();
				internal.child?.stderr?.resume();
			}
		});
	}

	private closeLog(internal: Internal) {
		if (internal.fd === undefined) return;
		try { closeSync(internal.fd); } catch { /* already closed */ }
		internal.fd = undefined;
	}

	private scheduleOutputClose(job: Job, internal: Internal) {
		internal.closeTimer ??= setTimeout(() => this.closeOutput(job, internal), CLOSE_GRACE_MS);
		internal.closeTimer.unref?.();
	}

	private closeOutput(job: Job, internal: Internal) {
		if (internal.outputClosed) return;
		internal.outputClosed = true;
		clearTimeout(internal.timeoutTimer);
		clearTimeout(internal.closeTimer);
		internal.child?.stdout?.destroy();
		internal.child?.stderr?.destroy();
		if (job.notifyPattern) this.queueMatches(job, internal, internal.lines.push());
		this.closeLog(internal);
		for (const wake of internal.outputListeners) wake();
		// Like Pi's built-in bash tool, a normal exit leaves intentionally detached descendants
		// (`nohup cmd &`) running. The shell is already reaped here, so a live group means survivors.
		if (!internal.killTimer && !job.killedBy && this.hasProcessGroup(job)) job.leftRunning = true;
		this.maybeFinalize(job, internal);
	}

	private maybeFinalize(job: Job, internal: Internal) {
		if (!internal.outputClosed || internal.finalizing) return;
		// Closing the shell's pipes does not imply a TERM-ignoring descendant stopped.
		if (internal.killTimer && this.hasProcessGroup(job)) return;
		clearTimeout(internal.killTimer);
		internal.killTimer = undefined;
		internal.finalizing = true;
		if (internal.matching) void internal.matching.then(() => this.finalize(job, internal));
		else this.finalize(job, internal);
	}

	private finalize(job: Job, internal: Internal) {
		job.endedAt = Date.now();
		internal.matcher?.close();
		internal.matcher = undefined;
		if (job.status === "running") {
			if (job.killedBy === "timeout") job.status = "timed_out";
			else if (job.killedBy) job.status = "killed";
			else job.status = "exited";
		}
		if (job.status === "exited" && job.exitCode === null && job.signal) job.status = "killed";
		for (const wake of internal.outputListeners) wake();
		internal.resolveFinished();
		if (!this.stopped) this.options.onExit?.(job);
		this.options.onChange?.();
	}

	private hasProcessGroup(job: Job): boolean {
		if (job.pid === undefined || process.platform === "win32") return false;
		try { return process.kill(-job.pid, 0); }
		catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
	}

	private signalGroup(job: Job, signal: NodeJS.Signals) {
		if (job.pid === undefined) return;
		try { process.kill(process.platform === "win32" ? job.pid : -job.pid, signal); }
		catch { /* group already gone or inaccessible; never fall back to a possibly reused PID */ }
	}

	private terminate(job: Job, internal: Internal, graceMs: number) {
		this.signalGroup(job, "SIGTERM");
		internal.killTimer = setTimeout(() => {
			internal.killTimer = undefined;
			this.signalGroup(job, "SIGKILL");
			if (!internal.outputClosed) this.scheduleOutputClose(job, internal);
			this.maybeFinalize(job, internal);
		}, graceMs);
	}

	/** Stop a job: SIGTERM to its process group, then SIGKILL after a grace period. */
	async kill(id: string, by: KillSource, graceMs = KILL_GRACE_MS): Promise<Job | undefined> {
		const job = this.jobs.get(id);
		const internal = this.internals.get(id);
		if (!job || !internal) return undefined;
		if (job.status === "running" && !internal.finalizing && !job.killedBy) {
			job.killedBy = by;
			if (!internal.killTimer) this.terminate(job, internal, graceMs);
		}
		await internal.finished;
		return job;
	}

	/** Resolves once the job has finished and its log is closed. */
	whenFinished(id: string): Promise<void> {
		return this.internals.get(id)?.finished ?? Promise.resolve();
	}

	/** The unread range starts at a line boundary when filtering, even after a raw read. */
	readOffset(id: string, filtered: boolean): number {
		return (filtered ? this.internals.get(id)?.readLineOffset : this.jobs.get(id)?.readOffset) ?? 0;
	}

	/** Wait for new logged bytes (or complete matching lines), exit, timeout, or cancellation. */
	async waitFor(id: string, options: { timeoutMs: number; filter?: RegExp; signal?: AbortSignal; afterOffset?: number }): Promise<"exit" | "output" | "timeout" | "aborted"> {
		const job = this.jobs.get(id);
		const internal = this.internals.get(id);
		if (!job || !internal || job.status !== "running") return "exit";
		const { filter, signal } = options;
		if (signal?.aborted) return "aborted";
		const end = () => filter && !internal.outputClosed ? internal.completeOffset : job.bytes;
		let from = options.afterOffset ?? end();
		const matcher = filter && new RegexMatcher(filter);
		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
		const stop = () => deadline.abort();
		signal?.addEventListener("abort", stop, { once: true });
		try {
			while (!deadline.signal.aborted) {
				if (job.status !== "running") return "exit";
				const to = end();
				if (to > from) {
					if (!matcher) return "output";
					const read = await this.scanLog(job, from, to, matcher, { maxBytes: 0, maxLines: 0, signal: deadline.signal });
					if (read.matchedLines) return "output";
					from = to;
					continue;
				}
				await new Promise<void>((resolve) => {
					const wake = () => {
						internal.outputListeners.delete(wake);
						deadline.signal.removeEventListener("abort", wake);
						resolve();
					};
					internal.outputListeners.add(wake);
					deadline.signal.addEventListener("abort", wake, { once: true });
				});
			}
		} catch (error) {
			if (!deadline.signal.aborted) throw error;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
			matcher?.close();
		}
		return signal?.aborted ? "aborted" : "timeout";
	}

	/** Read and advance a snapshot of the unread log. Filtered reads leave partial lines pending. */
	async read(id: string, options: { fromStart?: boolean; fromOffset?: number; filter?: RegExp; maxBytes: number; maxLines: number; signal?: AbortSignal }): Promise<OutputRead | undefined> {
		const job = this.jobs.get(id);
		const internal = this.internals.get(id);
		if (!job || !internal) return undefined;
		const { filter } = options;
		const from = options.fromOffset ?? (options.fromStart ? 0 : this.readOffset(id, Boolean(filter)));
		const lineEnd = internal.outputClosed ? job.bytes : internal.completeOffset;
		const to = filter ? lineEnd : job.bytes;
		let result: OutputRead;
		if (filter) {
			const matcher = new RegexMatcher(filter);
			try { result = await this.scanLog(job, from, to, matcher, options); }
			finally { matcher.close(); }
		} else {
			result = this.readBytes(job, from, to, options.maxBytes);
		}
		job.readOffset = Math.max(job.readOffset, to);
		internal.readLineOffset = Math.max(internal.readLineOffset, lineEnd);
		return result;
	}

	private readBytes(job: Job, from: number, to: number, maxBytes: number): OutputRead {
		if (to <= from) return { text: "", skippedBytes: 0, fromOffset: from, toOffset: to };
		const start = Math.max(from, to - maxBytes);
		const buffer = Buffer.alloc(to - start);
		const fd = openSync(job.logPath, "r");
		try {
			const read = readSync(fd, buffer, 0, buffer.length, start);
			return { text: sanitize(buffer.subarray(0, read).toString("utf8")), skippedBytes: start - from, fromOffset: from, toOffset: to };
		} finally { closeSync(fd); }
	}

	private async scanLog(job: Job, from: number, to: number, matcher: RegexMatcher, options: { maxBytes: number; maxLines: number; signal?: AbortSignal }): Promise<OutputRead> {
		const meta = { skippedBytes: 0, fromOffset: from, toOffset: to };
		if (to <= from) return { ...meta, text: "", matchedLines: 0 };
		options.signal?.throwIfAborted();
		const fd = await open(job.logPath, "r");
		const buffer = Buffer.alloc(READ_CHUNK_BYTES);
		const kept: { line: string; bytes: number }[] = [];
		let head = 0;
		let matched = 0;
		let keptBytes = 0;
		const scan = async (lines: string[]) => {
			const indices = await matcher.match(lines, options.signal);
			matched += indices.length;
			if (options.maxLines === 0) return;
			for (const index of indices) {
				const line = lines[index];
				const bytes = Buffer.byteLength(line) + 1;
				kept.push({ line, bytes });
				keptBytes += bytes;
				while (kept.length - head > options.maxLines || keptBytes > options.maxBytes + 1) keptBytes -= kept[head++].bytes;
				if (head >= 1024) {
					kept.splice(0, head);
					head = 0;
				}
			}
		};
		try {
			// A scan may start just after CR with the LF of a split CRLF still unread.
			const afterCR = from > 0 && (await fd.read(buffer, 0, 1, from - 1)).bytesRead === 1 && buffer[0] === 0x0d;
			const lines = new OutputLines(afterCR);
			for (let position = from; position < to;) {
				options.signal?.throwIfAborted();
				const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, to - position), position);
				if (!bytesRead) break;
				position += bytesRead;
				await scan(lines.push(buffer.subarray(0, bytesRead)));
				if (options.maxLines === 0 && matched) return { ...meta, text: "", matchedLines: matched };
			}
			await scan(lines.push());
			const result = kept.slice(head).map(({ line }) => line);
			return { ...meta, text: result.join("\n"), matchedLines: matched, omittedLines: matched - result.length };
		} finally { await fd.close(); }
	}

	/** Last `maxBytes` of a job's log, without moving the read cursor. */
	tail(id: string, maxBytes: number): string {
		const job = this.jobs.get(id);
		return job ? this.readBytes(job, 0, job.bytes, maxBytes).text : "";
	}

	/** Kill every running job and wait briefly; used on session shutdown. */
	async shutdown(graceMs = 3000): Promise<void> {
		this.stopped = true;
		for (const internal of this.internals.values()) internal.matcher?.close();
		await Promise.all(this.running().map((job) => this.kill(job.id, "shutdown", graceMs)));
	}

	/** Synchronous last-resort cleanup for process exit. */
	killAllSync(): void {
		for (const job of this.running()) {
			if (!this.internals.get(job.id)?.finalizing) this.signalGroup(job, "SIGKILL");
		}
	}
}
