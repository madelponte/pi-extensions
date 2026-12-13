# Background Bash

> Compatibility: reviewed against Pi 1.8.0.

Lets the model run long shell commands in the background, much like Claude Code's background Bash. The model can keep working or end its turn. When the job finishes, or prints a line matching a wake-up pattern, a message is injected into the session and starts a new turn if Pi is idle.

## Tools

| Tool | Purpose |
| --- | --- |
| `bash_background` | Start `command` with Pi's configured shell (`shellPath` and `shellCommandPrefix` settings honored) in the session's working directory. Returns with a job ID, PID, and log path as soon as the shell launches, without waiting for the command to finish. Launch failures return a tool error. Options: `description`, `timeout_seconds` (1–2,147,483; omitted means no limit), `notify_on_exit` (default `true`), `notify_pattern`. |
| `bash_output` | Status plus output since the last read (`since: "new"`, default) or the whole log (`since: "all"`). `filter` searches complete lines, including the final unterminated line after the job stops writing. An earlier unfiltered read can show part of a line without consuming that line for a subsequent filter. `wait_seconds` (≤ 600) blocks until new (matching) logged output appears or the job ends. |
| `bash_kill` | SIGTERM to the job's process group, then SIGKILL after 5 seconds if needed, even if the shell has already closed its pipes. No exit notification follows. |
| `bash_jobs` | List this session's jobs. |

Commands run with the same `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` variables as the built-in `bash` tool. Output (stdout and stderr interleaved) is written to:

```text
$TMPDIR/pi-background-bash-<uid>/<session-id>/<job-id>.log
```

Directories are `0700` and logs `0600`. Logs are created exclusively so a new job never appends to a retained log. Each log is capped at 64 MiB; later output is discarded but still matched against `notify_pattern`. Logs are not deleted automatically, so the model can still `grep` them after the job ends. Tool output is truncated to Pi's standard 2000 lines / 50 KB, keeping the end, and always names the log path.

`filter` and `notify_pattern` take JavaScript regular expressions without delimiters or flags, up to 2048 characters. Matching considers the first 8192 characters of each line and runs in worker threads. If a batch exceeds 500 ms, the filter reports an error or the notification pattern is disabled with a warning; the job and its log are unaffected.

## Notifications

Notifications are `background-job` custom messages. They are delivered as steering messages: when Pi is idle they start a new turn, and while the model is working they arrive before its next model call.

- **Exit:** status (exit code, killed, timed out), duration, any pending pattern matches, a note when the job left processes running (see [Lifecycle](#lifecycle)), the last 40 lines (≤ 4 KB), and the log path. Sent when the job exits on its own or hits `timeout_seconds`. It is not sent when `notify_on_exit` is false, when the model stops the job with `bash_kill`, or when a `bash_output` wait successfully returns the job's final status. Failed or cancelled waits don't suppress it.
- **Pattern match:** complete output lines matching `notify_pattern`. While a job is running, batches wait at least 2 s and are sent at most once per 15 s per job, up to 40 lines and 4 KiB of matching output per preview, including previews attached to exit notices. Older lines are counted rather than shown, and an oversized line can be shown in part. After 25 pattern messages, pattern wake-ups for that job turn off and the exit notification remains. Unfiltered, untruncated reads suppress pending batches when the entire batch has been shown. Pending matches at exit are included with the exit notification, or sent on their own if that notification is off or a `bash_output` wait observed the exit.
- **User kill** through `/jobs` records an exit message without starting a turn.

In the TUI, messages render as a compact card with the last few lines; expand them with the configured tool-expand key.

## Lifecycle

- Jobs keep running when the model ends its turn.
- A job ends when its shell exits. As with Pi's built-in `bash` tool, processes the command detached (`nohup cmd &`, `cmd &` with redirected output, `setsid`) are not signaled and keep running. They are no longer tracked: no status, notifications, `bash_kill`, or shutdown cleanup. When members of the job's process group are still alive at exit, the exit notification, `bash_output`, and `/jobs show` report it with the process group ID (the job's PID) so they can be found or stopped manually. To keep a long-lived process tracked and matched against `notify_pattern`, make it the job's command (for example `watch.py 42 | tee watch.log`).
- Running jobs are stopped when the session runtime shuts down: quitting Pi, `/reload`, `/new`, `/resume`, `/fork`, or `/clone`. No notifications are sent for these kills. On Unix, cleanup, `bash_kill`, and `timeout_seconds` signal the job's whole process group; descendants that moved to their own group with `setsid` are not reached. On Windows, only the shell process is signaled. A synchronous SIGKILL on process `exit` backs this up.
- Jobs are not re-attached after a restart or resume. Their logs remain on disk.
- At most 16 jobs may run at once per session.
- `bash_background` refuses to run in print and JSON modes, where the process exits before a job could report back.

## Commands

- `/jobs` opens a picker that lists every job with its full command (multi-line commands joined with `⏎`), running jobs first. Pick one to show its details, show its recent output, or kill it.
- `/jobs list` shows the details of all running jobs: ID, description, status, the full command, working directory, PID, start time, timeout, wake pattern, and log path. `/jobs list all` includes finished jobs.
- `/jobs show <id>` shows one job's details.
- `/jobs kill <id>` kills a job directly.

Job IDs complete with Tab after `show` and `kill`.

Pi's bottom bar is plain text and can't be clicked, so the status line ends with a `/jobs` hint pointing to these commands.

While jobs are running, Pi's bottom bar shows a highlighted count such as `⏵ 2 background shells running · /jobs`. It updates as jobs start and end, and disappears when none are left.

## Safety

The [safety guard](../safety-guard/README.md) scans `bash_background` commands with the same rules, prompts, and unattended/no-UI denials as the built-in `bash` tool. `bash_kill` and `/jobs kill` only signal jobs this extension started, so they are not guarded.

## Example: qualification deployment watcher

```text
bash_background {
  "command": "scripts/qual/watch.py 42",
  "description": "watch deployment 42",
  "notify_pattern": "^== .*'failed'"
}
```

`watch.py` exits when the deployment reaches a terminal state or its own timeout (printing `TIMEOUT`), which triggers the exit notification with its final `==` state lines. The pattern wakes the model earlier when a `==` summary line shows a host, VM, or cluster in the `failed` state while the deployment is still running. Expect a match on the final summary of a failed deployment too, in which case the exit notification soon follows.

## Tests

```bash
node background-bash/jobs-test.ts
node background-bash/extension-test.ts ~/.local/lib/node_modules/@earendil-works/pi-coding-agent
pi --no-extensions --offline --list-models -e ./background-bash/index.ts
```

`jobs-test.ts` exercises real, harmless shell processes, including split-line reads, regex deadlines, process-group escalation, detached processes surviving a normal exit, timeout overflow rejection, and log ID collisions. `extension-test.ts` loads the extension through Pi's loader with a mocked context and checks tools, spawn failures, bounded notifications, exit delivery after a failed wait, shutdown cleanup, non-UI refusal, and renderer width bounds. Neither test starts a Pi session or calls a model or MCP server.

## Layout

- `index.ts`: tools, notifications, message renderer, `/jobs` command, and lifecycle.
- `jobs.ts`: job manager (spawn, logging, line matching, wait, kill).
- `regex.ts`: worker-backed regex matching with a per-batch deadline.
- `jobs-test.ts`, `extension-test.ts`: tests.
