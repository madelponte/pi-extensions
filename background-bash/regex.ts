import { Worker } from "node:worker_threads";

export const MAX_PATTERN_CHARS = 2048;
const MATCH_TIMEOUT_MS = 500;

// Only this fixed program is evaluated. Patterns and log lines are sent as data.
const MATCH_PROGRAM = `
	const { parentPort, workerData } = require("node:worker_threads");
	const regex = new RegExp(workerData.source, workerData.flags);
	parentPort.on("message", (lines) => {
		const indices = [];
		for (let index = 0; index < lines.length; index++) {
			regex.lastIndex = 0;
			if (regex.test(lines[index])) indices.push(index);
		}
		parentPort.postMessage(indices);
	});
`;

/** One worker per active scan, reused between batches and terminated on timeout or cancellation. */
export class RegexMatcher {
	private worker?: Worker;
	private closed = false;
	private pending?: (error?: Error, indices?: number[]) => void;
	private readonly pattern: RegExp;

	constructor(pattern: RegExp) {
		this.pattern = pattern;
	}

	async match(lines: string[], signal?: AbortSignal): Promise<number[]> {
		signal?.throwIfAborted();
		if (this.closed || this.pending) throw new Error("Regular expression worker is not available.");
		if (!lines.length) return [];
		try {
			if (!this.worker) {
				const worker = this.worker = new Worker(MATCH_PROGRAM, {
					eval: true,
					workerData: { source: this.pattern.source, flags: this.pattern.flags },
				});
				worker.on("message", (indices: number[]) => this.pending?.(undefined, indices));
				worker.on("error", (error: Error) => this.close(error));
				worker.once("exit", () => this.close(new Error("Regular expression worker exited.")));
				worker.unref();
			}
			return await new Promise((resolve, reject) => {
				const onAbort = () => this.close(new Error("Regular expression matching aborted."));
				const timer = setTimeout(() => this.close(new Error(`Regular expression matching exceeded ${MATCH_TIMEOUT_MS} ms; use a simpler pattern.`)), MATCH_TIMEOUT_MS);
				this.pending = (error, indices) => {
					this.pending = undefined;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					if (error) reject(error);
					else resolve(indices!);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				this.worker!.postMessage(lines);
			});
		} catch (error) {
			this.close();
			throw error;
		}
	}

	close(error = new Error("Regular expression worker closed.")) {
		if (this.closed) return;
		this.closed = true;
		this.pending?.(error);
		void this.worker?.terminate();
		this.worker = undefined;
	}
}
