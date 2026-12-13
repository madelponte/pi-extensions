import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	getShellConfig,
	truncateTail,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { describeStatus, formatDuration, JobManager, MAX_LOG_BYTES, MAX_TIMEOUT_SECONDS, type Job, type ShellSpec } from "./jobs.ts";
import { MAX_PATTERN_CHARS } from "./regex.ts";

export const MESSAGE_TYPE = "background-job";
/** Longest a single bash_output call may block. */
export const MAX_WAIT_SECONDS = 600;
/** Quiet period that batches pattern matches into one notification. */
export const MATCH_DEBOUNCE_MS = 2000;
/** Minimum spacing between pattern notifications for one job. */
export const MATCH_MIN_INTERVAL_MS = 15_000;
/** Pattern notifications per job before pattern wake-ups are turned off. */
export const MAX_MATCH_NOTIFICATIONS = 25;
const MAX_MATCH_LINES = 40;
const NOTIFY_MATCH_BYTES = 4 * 1024;
const NOTIFY_TAIL_BYTES = 4 * 1024;
const NOTIFY_TAIL_LINES = 40;

export interface JobSnapshot {
	id: string;
	command: string;
	description?: string;
	cwd: string;
	pid?: number;
	logPath: string;
	status: Job["status"];
	exitCode?: number | null;
	signal?: string | null;
	error?: string;
	startedAt: string;
	endedAt?: string;
	durationMs: number;
	outputBytes: number;
	notifyPattern?: string;
	notifyError?: string;
	notifyOnExit: boolean;
	timeoutSeconds?: number;
	killedBy?: string;
	leftRunning?: boolean;
}

export interface NotificationDetails {
	kind: "exit" | "match";
	job: JobSnapshot;
	lines?: string[];
	droppedLines?: number;
	tail?: string;
	patternDisabled?: boolean;
}

function snapshot(job: Job): JobSnapshot {
	return {
		id: job.id,
		command: job.command,
		description: job.description,
		cwd: job.cwd,
		pid: job.pid,
		logPath: job.logPath,
		status: job.status,
		exitCode: job.exitCode,
		signal: job.signal,
		error: job.error,
		startedAt: new Date(job.startedAt).toISOString(),
		endedAt: job.endedAt === undefined ? undefined : new Date(job.endedAt).toISOString(),
		durationMs: (job.endedAt ?? Date.now()) - job.startedAt,
		outputBytes: job.totalBytes,
		notifyPattern: job.notifyPattern?.source,
		notifyError: job.notifyError,
		notifyOnExit: job.notifyOnExit,
		timeoutSeconds: job.timeoutSeconds,
		killedBy: job.killedBy,
		leftRunning: job.leftRunning,
	};
}

function leftRunningNote(job: Job): string {
	return `Processes started by this job were still running when it ended (process group ${job.pid}); they are not tracked or stopped by this extension.`;
}

/** Footer status for running jobs; `style` colors it. */
export function statusText(running: number, style: (text: string) => string = (text) => text): string {
	return style(`⏵ ${running} background shell${running === 1 ? "" : "s"} running · /jobs`);
}

function label(job: Pick<Job, "id" | "description" | "command">): string {
	const name = job.description || job.command.split("\n")[0];
	return `${job.id} (${name.length > 80 ? `${name.slice(0, 77)}...` : name})`;
}

function compileRegex(source: string | undefined, field: string): RegExp | undefined {
	if (source === undefined || source === "") return undefined;
	if (source.length > MAX_PATTERN_CHARS) throw new Error(`${field} must be at most ${MAX_PATTERN_CHARS} characters.`);
	try {
		return new RegExp(source);
	} catch (error) {
		throw new Error(`Invalid ${field} regular expression: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function expandHome(path: string): string {
	return path === "~" ? homedir() : path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

const startSchema = Type.Object({
	command: Type.String({ description: "Bash command to run in the background" }),
	description: Type.Optional(Type.String({ description: "Short human-readable label, e.g. 'watch deployment 42'" })),
	timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: "Kill the job after this many seconds (default: no limit)" })),
	notify_on_exit: Type.Optional(Type.Boolean({ description: "Send a message (starting a new turn if idle) when the job ends. Default true." })),
	notify_pattern: Type.Optional(Type.String({
		maxLength: MAX_PATTERN_CHARS,
		description: "JavaScript regular expression (no slashes or flags). Complete output lines matching it are sent in batches, starting a new turn if idle. Slow patterns are disabled.",
	})),
});

const outputSchema = Type.Object({
	job_id: Type.String({ description: "Job ID returned by bash_background" }),
	since: Type.Optional(StringEnum(["new", "all"] as const, { description: "'new' (default): output since the last bash_output read; 'all': whole log" })),
	filter: Type.Optional(Type.String({ maxLength: MAX_PATTERN_CHARS, description: "JavaScript regular expression; return only matching lines. Slow patterns are rejected." })),
	wait_seconds: Type.Optional(Type.Integer({
		minimum: 0,
		maximum: MAX_WAIT_SECONDS,
		description: `Block up to this many seconds (max ${MAX_WAIT_SECONDS}) until new output (matching filter, if given) appears or the job ends`,
	})),
});

const killSchema = Type.Object({
	job_id: Type.String({ description: "Job ID returned by bash_background" }),
});

export type BashBackgroundInput = { command: string; description?: string; timeout_seconds?: number; notify_on_exit?: boolean; notify_pattern?: string };

export default function backgroundBash(pi: ExtensionAPI) {
	let manager: JobManager | undefined;
	let uiCtx: ExtensionContext | undefined;
	let active = false;
	const pendingMatches = new Map<string, {
		lines: string[]; dropped: number; timer?: ReturnType<typeof setTimeout>;
		lastSentAt: number; sent: number; source: string; through: number;
	}>();
	const visibleThrough = new Map<string, number>();
	const exitWaits = new Map<Job, { count: number }>();
	const exitHook = () => manager?.killAllSync();

	function updateStatus() {
		if (!uiCtx?.hasUI || !active) return;
		const running = manager?.running().length ?? 0;
		uiCtx.ui.setStatus("background-bash", running ? statusText(running, (text) => uiCtx!.ui.theme.fg("warning", text)) : undefined);
	}

	function send(content: string, details: NotificationDetails, triggerTurn: boolean) {
		if (!active) return;
		pi.sendMessage({ customType: MESSAGE_TYPE, content, display: true, details }, { triggerTurn, deliverAs: "steer" });
	}

	function takeMatches(jobId: string) {
		const pending = pendingMatches.get(jobId);
		if (!pending || pending.lines.length === 0) return { lines: [] as string[], dropped: 0, partial: false };
		clearTimeout(pending.timer);
		pending.timer = undefined;
		// Use a trailing newline so a final blank match counts as a line too.
		const preview = truncateTail(`${pending.lines.join("\n")}\n`, { maxLines: MAX_MATCH_LINES, maxBytes: NOTIFY_MATCH_BYTES });
		const lines = preview.truncated ? preview.content.split("\n") : pending.lines;
		const dropped = pending.dropped + pending.lines.length - lines.length;
		pending.lines = [];
		pending.dropped = 0;
		return { lines, dropped, partial: preview.lastLinePartial };
	}

	function flushMatches(job: Job) {
		const pending = pendingMatches.get(job.id);
		if (!pending) return;
		const { lines, dropped, partial } = takeMatches(job.id);
		if (lines.length === 0) return;
		pending.sent++;
		pending.lastSentAt = Date.now();
		const running = job.status === "running";
		const patternDisabled = running && pending.sent >= MAX_MATCH_NOTIFICATIONS;
		if (patternDisabled) job.notifyPattern = undefined;
		const content = [
			`Background job ${label(job)} printed ${lines.length + dropped} line(s) matching /${pending.source}/${running ? `; still running (${formatDuration(Date.now() - job.startedAt)})` : " before it finished"}.`,
			dropped ? `[${dropped} earlier matching line(s) omitted]` : undefined,
			partial ? "[First shown matching line truncated]" : undefined,
			...lines,
			patternDisabled ? `Pattern notifications for this job are now off after ${MAX_MATCH_NOTIFICATIONS} messages; exit notification is unchanged.` : undefined,
			`Full log: ${job.logPath}. Use bash_output for more.`,
		].filter((line) => line !== undefined).join("\n");
		send(content, { kind: "match", job: snapshot(job), lines, droppedLines: dropped, patternDisabled }, job.killedBy !== "user");
	}

	function onMatches(job: Job, lines: string[], through: number) {
		if (through <= (visibleThrough.get(job.id) ?? 0)) return;
		let pending = pendingMatches.get(job.id);
		if (!pending) pendingMatches.set(job.id, pending = { lines: [], dropped: 0, lastSentAt: 0, sent: 0, source: job.notifyPattern!.source, through });
		pending.through = through;
		pending.lines.push(...lines);
		if (pending.lines.length > MAX_MATCH_LINES) {
			pending.dropped += pending.lines.length - MAX_MATCH_LINES;
			pending.lines.splice(0, pending.lines.length - MAX_MATCH_LINES);
		}
		if (pending.timer) return;
		const delay = Math.max(MATCH_DEBOUNCE_MS, pending.lastSentAt + MATCH_MIN_INTERVAL_MS - Date.now());
		pending.timer = setTimeout(() => {
			pending.timer = undefined;
			flushMatches(job);
		}, delay);
	}

	function beginExitWait(job: Job) {
		let waits = exitWaits.get(job);
		if (!waits) exitWaits.set(job, waits = { count: 0 });
		waits.count++;
		return (observed: boolean) => {
			if (exitWaits.get(job) !== waits) return;
			if (--waits.count > 0 && !observed) return;
			exitWaits.delete(job);
			if (job.status !== "running") reportExit(job, observed);
		};
	}

	function onExit(job: Job) {
		// Wait for an actual tool result: the final log read can fail or be cancelled.
		if (exitWaits.has(job)) {
			const pending = pendingMatches.get(job.id);
			if (pending) {
				clearTimeout(pending.timer);
				pending.timer = undefined;
			}
			return;
		}
		reportExit(job, false);
	}

	function reportExit(job: Job, observed: boolean) {
		try {
			if (job.status === "failed" || job.killedBy === "model" || job.killedBy === "shutdown") return;
			if (!job.notifyOnExit || observed) {
				flushMatches(job);
				return;
			}
			const source = pendingMatches.get(job.id)?.source;
			const { lines, dropped, partial } = takeMatches(job.id);
			let tail = "";
			let outputSummary = "No output.";
			try {
				tail = truncateTail(manager?.tail(job.id, NOTIFY_TAIL_BYTES) ?? "", { maxLines: NOTIFY_TAIL_LINES, maxBytes: NOTIFY_TAIL_BYTES }).content;
				if (tail) outputSummary = `Last output:\n${tail}`;
			} catch {
				outputSummary = "Could not read the log tail.";
			}
			const content = [
				`Background job ${label(job)} ${describeStatus(job)} after ${formatDuration((job.endedAt ?? Date.now()) - job.startedAt)}.`,
				`Command: ${job.command}`,
				lines.length ? `Lines matching /${source}/${dropped ? ` (${dropped} earlier omitted)` : ""}:` : undefined,
				partial ? "[First shown matching line truncated]" : undefined,
				...lines,
				job.notifyError ? `Pattern notifications disabled: ${job.notifyError}` : undefined,
				job.leftRunning ? leftRunningNote(job) : undefined,
				outputSummary,
				`Full log: ${job.logPath}`,
			].filter((line) => line !== undefined).join("\n");
			// A user kill is reported without starting a turn; everything else wakes the model.
			send(content, { kind: "exit", job: snapshot(job), lines, droppedLines: dropped, tail }, job.killedBy !== "user");
		} finally {
			clearTimeout(pendingMatches.get(job.id)?.timer);
			pendingMatches.delete(job.id);
			visibleThrough.delete(job.id);
		}
	}

	function getManager(ctx: ExtensionContext): JobManager {
		if (!active) throw new Error("No active session.");
		const uid = typeof process.getuid === "function" ? process.getuid() : "user";
		const session = (ctx.sessionManager.getSessionId() || "ephemeral").replace(/[^A-Za-z0-9_-]/g, "_");
		manager ??= new JobManager({
			logDir: join(tmpdir(), `pi-background-bash-${uid}`, session),
			onExit,
			onMatches,
			onMatchError: (job) => uiCtx?.ui.notify(`Pattern notifications disabled for ${job.id}: ${job.notifyError}`, "warning"),
			onChange: updateStatus,
		});
		return manager;
	}

	function requireJob(id: string): Job {
		const job = manager?.get(id.trim());
		if (!job) {
			const known = manager?.list().map((entry) => entry.id).join(", ");
			throw new Error(`Unknown background job "${id}".${known ? ` Known jobs: ${known}.` : " No jobs have been started in this session."}`);
		}
		return job;
	}

	pi.on("session_start", (_event, ctx) => {
		active = true;
		uiCtx = ctx;
		process.removeListener("exit", exitHook);
		process.on("exit", exitHook);
		updateStatus();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!active) return;
		active = false;
		for (const pending of pendingMatches.values()) clearTimeout(pending.timer);
		pendingMatches.clear();
		visibleThrough.clear();
		exitWaits.clear();
		await manager?.shutdown();
		process.removeListener("exit", exitHook);
		if (ctx.hasUI) ctx.ui.setStatus("background-bash", undefined);
		uiCtx = undefined;
	});

	pi.registerTool({
		name: "bash_background",
		label: "Background Bash",
		description:
			"Start a bash command in the background and return immediately with a job ID. Output (stdout+stderr) goes to a log file. " +
			"When the job ends, a message with its status and last output is delivered automatically, starting a new turn if the agent is idle. " +
			"With notify_pattern, matching output lines are delivered the same way while the job runs. Jobs survive the end of a turn and are killed when Pi exits or the session is replaced or reloaded. " +
			"Processes the command detaches (nohup cmd &, setsid) keep running after it exits but are then untracked; to keep a process tracked, run it as the command itself. " +
			"Use bash_output to read or wait for output, bash_kill to stop a job, and bash_jobs to list jobs.",
		promptSnippet: "Run long commands (deployments, watchers, servers) in the background and get notified on exit or matching output",
		promptGuidelines: [
			"Use bash_background instead of bash for commands that may run longer than a few minutes or must keep running while you do other work.",
			"After starting a bash_background job whose result you only need when it finishes, either continue independent work or end your turn; its exit notification starts a new turn automatically. Do not poll it in a loop.",
			"Set bash_background's notify_pattern to wake on important intermediate lines (for example failures) of long jobs instead of polling with bash_output.",
		],
		parameters: startSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!ctx.hasUI) {
				throw new Error("bash_background is unavailable in non-interactive modes because the session ends before background jobs can report. Use bash instead.");
			}
			const notifyPattern = compileRegex(params.notify_pattern, "notify_pattern");
			const settings = pi.getSettings() as { shellPath?: string; shellCommandPrefix?: string };
			const shell: ShellSpec = { ...getShellConfig(settings.shellPath ? expandHome(settings.shellPath) : undefined), commandEnvVar: "PI_BASH_COMMAND" };
			const env: NodeJS.ProcessEnv = { ...process.env };
			env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (sessionFile) env.PI_SESSION_FILE = sessionFile;
			if (ctx.model) {
				env.PI_PROVIDER = ctx.model.provider;
				env.PI_MODEL = ctx.model.id;
			}
			if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = String(ctx.thinkingLevel);
			const job = await getManager(ctx).start({
				command: params.command,
				commandPrefix: settings.shellCommandPrefix,
				description: params.description,
				cwd: ctx.cwd,
				env,
				shell,
				timeoutSeconds: params.timeout_seconds,
				notifyPattern,
				notifyOnExit: params.notify_on_exit ?? true,
			});
			if (job.status === "failed") throw new Error(`Failed to start background job: ${job.error}`);
			const notes = [
				job.notifyOnExit ? "You will be notified when it ends." : "Exit notification is off; check it with bash_output.",
				notifyPattern ? `Lines matching /${notifyPattern.source}/ will also be delivered as messages.` : undefined,
				params.timeout_seconds ? `It will be killed after ${params.timeout_seconds}s.` : undefined,
			].filter(Boolean).join(" ");
			return {
				content: [{ type: "text", text: `Started background job ${job.id} (pid ${job.pid}). Log: ${job.logPath}\n${notes}` }],
				details: { job: snapshot(job) },
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const command = typeof args.command === "string" ? args.command : "";
			let line = theme.fg("toolTitle", theme.bold("bg $ ")) + theme.fg("text", command.split("\n")[0] ?? "");
			if (command.includes("\n")) line += theme.fg("dim", " …");
			if (args.description) line += theme.fg("muted", `  # ${args.description}`);
			if (args.notify_pattern) line += theme.fg("dim", `  wake on /${args.notify_pattern}/`);
			text.setText(line);
			return text;
		},
	});

	pi.registerTool({
		name: "bash_output",
		label: "Background Output",
		description:
			`Read output from a bash_background job, optionally waiting for new output or exit. Returns the job status and output. ` +
			`Unfiltered output keeps the last ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}; with filter, the last ${DEFAULT_MAX_LINES} matching lines. The full log path is always included.`,
		promptSnippet: "Read, filter, or briefly wait for output of a bash_background job",
		parameters: outputSchema,
		async execute(_toolCallId, params, signal, _onUpdate) {
			const job = requireJob(params.job_id);
			const filter = compileRegex(params.filter, "filter");
			const since = params.since ?? "new";
			const fromOffset = since === "all" ? 0 : manager!.readOffset(job.id, Boolean(filter));
			let waited: string | undefined;
			const waitSeconds = job.status === "running" ? params.wait_seconds : undefined;
			const finishWait = waitSeconds ? beginExitWait(job) : undefined;
			let observed = false;
			try {
				if (waitSeconds) {
					waited = await manager!.waitFor(job.id, {
						timeoutMs: waitSeconds * 1000, filter, signal,
						afterOffset: since === "new" ? fromOffset : undefined,
					});
				}
				if (filter && signal?.aborted) waited = "aborted";
				const read = filter && signal?.aborted ? undefined : (await manager!.read(job.id, {
					fromOffset, filter, maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, signal,
				}))!;
				const truncation = truncateTail(read?.text ?? "", { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
				// Account for both queued matches and batches the worker hasn't returned yet.
				if (!filter && read && !read.skippedBytes && !truncation.truncated && job.status === "running") {
					const visible = visibleThrough.get(job.id) ?? 0;
					const through = Math.min(read.toOffset, MAX_LOG_BYTES); // The cap marker is not process output.
					if (read.fromOffset <= visible && through > visible) {
						visibleThrough.set(job.id, through);
						const pending = pendingMatches.get(job.id);
						if (pending && pending.through <= through) takeMatches(job.id);
					}
				}
				const header = [
					`Job ${label(job)}: ${describeStatus(job)}, ${formatDuration((job.endedAt ?? Date.now()) - job.startedAt)}${job.status === "running" ? " so far" : ""}.`,
					waited === "timeout" ? `No ${filter ? "matching " : ""}output within ${waitSeconds}s.` : undefined,
					waited === "aborted" ? "Wait aborted." : undefined,
					filter && read ? `${read.matchedLines ?? 0} line(s) matching /${filter.source}/ in ${since === "all" ? "the whole log" : "new output"}.` : undefined,
					job.notifyError ? `Pattern notifications disabled: ${job.notifyError}` : undefined,
					job.leftRunning ? leftRunningNote(job) : undefined,
				].filter(Boolean).join(" ");
				const omitted = read?.skippedBytes || read?.omittedLines || truncation.truncated
					? `[Earlier output omitted: showing ${truncation.outputLines} line(s), ${formatSize(truncation.outputBytes)}. Full log: ${job.logPath}]`
					: undefined;
				const body = truncation.content || (since === "all" ? "(no output)" : "(no new output)");
				const result = {
					content: [{ type: "text" as const, text: [header, omitted, body, omitted ? undefined : `Log: ${job.logPath}`].filter(Boolean).join("\n") }],
					details: { job: snapshot(job), waited: waited ?? null, truncated: Boolean(omitted) },
				};
				observed = result.details.job.status !== "running" && !signal?.aborted && waited !== "aborted";
				return result;
			} finally {
				finishWait?.(observed);
			}
		},
	});

	pi.registerTool({
		name: "bash_kill",
		label: "Kill Background Job",
		description: "Stop a bash_background job: SIGTERM to its process group, then SIGKILL after 5 seconds. No exit notification is sent for jobs killed this way.",
		promptSnippet: "Stop a bash_background job",
		parameters: killSchema,
		async execute(_toolCallId, params) {
			const job = requireJob(params.job_id);
			const wasRunning = job.status === "running";
			await manager!.kill(job.id, "model");
			const tail = truncateTail(manager!.tail(job.id, NOTIFY_TAIL_BYTES), { maxLines: 20, maxBytes: NOTIFY_TAIL_BYTES }).content;
			return {
				content: [{ type: "text", text: `${wasRunning ? "Stopped" : "Job was already finished:"} ${label(job)}: ${describeStatus(job)}.${tail ? `\nLast output:\n${tail}` : ""}\nLog: ${job.logPath}` }],
				details: { job: snapshot(job) },
			};
		},
	});

	pi.registerTool({
		name: "bash_jobs",
		label: "Background Jobs",
		description: "List bash_background jobs from this session with their status, run time, and log path.",
		promptSnippet: "List bash_background jobs",
		parameters: Type.Object({}),
		async execute() {
			const jobs = manager?.list() ?? [];
			const text = jobs.length === 0
				? "No background jobs in this session."
				: jobs.map((job) => `${label(job)}: ${describeStatus(job)}, ${formatDuration((job.endedAt ?? Date.now()) - job.startedAt)}. Log: ${job.logPath}`).join("\n");
			return { content: [{ type: "text", text }], details: { jobs: jobs.map(snapshot) } };
		},
	});

	pi.registerMessageRenderer<NotificationDetails>(MESSAGE_TYPE, (message, options, theme) => {
		const details = message.details;
		const job = details?.job;
		let header: string;
		if (!job) header = theme.fg("accent", "background job");
		else if (details.kind === "match") header = theme.fg("warning", `⏵ ${job.id} matched`) + theme.fg("muted", ` ${job.description ?? job.command}`);
		else {
			const ok = job.status === "exited" && job.exitCode === 0;
			header = theme.fg(ok ? "success" : "error", `${ok ? "✓" : "✗"} ${job.id} ${describeStatus(job as unknown as Job)}`) +
				theme.fg("muted", ` after ${formatDuration(job.durationMs)} · ${job.description ?? job.command.split("\n")[0]}`);
		}
		const box = new Box(options.outputPad, 1, (text: string) => theme.bg("customMessageBg", text));
		let body: string;
		if (options.expanded) {
			body = typeof message.content === "string" ? message.content : "";
		} else {
			const preview = (details?.lines?.length ? details.lines : (details?.tail ?? "").split("\n").filter(Boolean)).slice(-3);
			body = [...preview.map((line) => theme.fg("dim", line)), options.keyHint("app.tools.expand", "to expand")].join("\n");
		}
		box.addChild(new Text(`${header}\n${body}`, 0, 0));
		return box;
	});

	function jobDetails(job: Job): string {
		const lines = [
			`${job.id}${job.description ? ` — ${job.description}` : ""}`,
			`Status: ${describeStatus(job)}, ${formatDuration((job.endedAt ?? Date.now()) - job.startedAt)}${job.status === "running" ? " so far" : ""}`,
			`Command:\n${job.command.split("\n").map((line) => `  ${line}`).join("\n")}`,
			`Directory: ${job.cwd}`,
			job.pid === undefined ? undefined : `PID: ${job.pid}`,
			`Started: ${new Date(job.startedAt).toLocaleTimeString()}`,
			job.timeoutSeconds ? `Timeout: ${job.timeoutSeconds}s` : undefined,
			job.notifyPattern ? `Wake pattern: /${job.notifyPattern.source}/` : undefined,
			job.notifyError ? `Pattern notifications disabled: ${job.notifyError}` : undefined,
			job.leftRunning ? leftRunningNote(job) : undefined,
			`Log: ${job.logPath}`,
		];
		return lines.filter((line) => line !== undefined).join("\n");
	}

	/** One-line picker entry: running jobs show their elapsed time, finished ones their outcome. */
	function pickerLabel(job: Job): string {
		const elapsed = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
		const state = job.status === "running" ? `running ${elapsed}` : describeStatus(job);
		const command = job.command.replace(/\s*\n\s*/g, " ⏎ ");
		return `${job.status === "running" ? "●" : "○"} ${job.id} [${state}] ${command}${job.description ? `  # ${job.description}` : ""}`;
	}

	async function killFromCommand(job: Job, ctx: ExtensionContext) {
		if (job.status !== "running") {
			ctx.ui.notify(`${job.id} already ${describeStatus(job)}`, "info");
			return;
		}
		await manager!.kill(job.id, "user");
		ctx.ui.notify(`${label(job)}: ${describeStatus(job)}`, "info");
	}

	pi.registerCommand("jobs", {
		description: "Show background shells and their commands (/jobs, /jobs list, /jobs show <id>, /jobs kill <id>)",
		getArgumentCompletions: (prefix) => {
			const jobs = manager?.list() ?? [];
			const options = [
				"list", "list all",
				...jobs.map((job) => `show ${job.id}`),
				...jobs.filter((job) => job.status === "running").map((job) => `kill ${job.id}`),
			];
			const items = options.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const [action, id, ...rest] = args.trim().split(/\s+/);
			const jobs = manager?.list() ?? [];
			if ((action === "kill" || action === "show") && id && rest.length === 0) {
				const job = manager?.get(id);
				if (!job) ctx.ui.notify(`Unknown job ${id}`, "warning");
				else if (action === "kill") await killFromCommand(job, ctx);
				else ctx.ui.notify(jobDetails(job), "info");
				return;
			}
			if (action === "list") {
				const shown = id === "all" ? jobs : jobs.filter((job) => job.status === "running");
				ctx.ui.notify(shown.length
					? shown.map(jobDetails).join("\n\n")
					: id === "all" ? "No background jobs in this session." : "No background shells are running. Use /jobs list all to include finished jobs.", "info");
				return;
			}
			if (action) {
				ctx.ui.notify("Usage: /jobs [list [all] | show <id> | kill <id>]", "warning");
				return;
			}
			if (jobs.length === 0) {
				ctx.ui.notify("No background jobs in this session.", "info");
				return;
			}
			// Running jobs first, newest first within each group.
			const ordered = [...jobs].sort((a, b) =>
				Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
			const choices = ordered.map(pickerLabel);
			const picked = await ctx.ui.select("Background shells", choices);
			if (picked === undefined) return;
			const job = ordered[choices.indexOf(picked)];
			const actions = ["Show details", "Show recent output", ...(job.status === "running" ? ["Kill job"] : []), "Back"];
			const choice = await ctx.ui.select(pickerLabel(job), actions);
			if (choice === "Show details") {
				ctx.ui.notify(jobDetails(job), "info");
			} else if (choice === "Show recent output") {
				const tail = truncateTail(manager!.tail(job.id, NOTIFY_TAIL_BYTES), { maxLines: 20, maxBytes: NOTIFY_TAIL_BYTES }).content;
				ctx.ui.notify(`${job.id} — log: ${job.logPath}\n${tail || "(no output)"}`, "info");
			} else if (choice === "Kill job") {
				await killFromCommand(job, ctx);
			}
		},
	});
}
