# Repository Guide for Coding Agents

## Scope

This repository contains global extensions for the Pi coding agent. A single root guide is intentional: the repository is small, and extension-specific operational details already live in each extension's `README.md`. This file applies to every directory unless a future nested `AGENTS.md` overrides it.

## Read Pi documentation first

Before changing an extension, read Pi's extension documentation completely and follow the relevant cross-references and examples. In this environment, the primary references are:

- Extension API: `~/.local/lib/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`
- Additional docs: `~/.local/lib/node_modules/@earendil-works/pi-coding-agent/docs/`
- Extension examples: `~/.local/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/`

For custom TUI work, also read `docs/tui.md` and any linked keybinding/theme documentation. Prefer current Pi APIs and examples over assumptions from older versions.

## Compatibility baseline

The extensions were last reviewed against Pi `1.8.0`. Before a future upgrade, read the installed package's `CHANGELOG.md` from this baseline forward, then re-run the extension load checks and targeted tests below. Pi 1.0 makes fullscreen TUI mode the default, so custom components must remain width-bounded and work in both fullscreen and regular modes. Custom tool parameters and details must remain JSON-compatible; tool parameter schemas must use JSON Schema features supported by `@earendil-works/pi-schema`. User-interaction tools should use `model-only` exposure. Custom TUI components must honor the injected `KeybindingsManager` for standard navigation and selection actions, derive displayed configurable-key hints from that manager, set `capturesViewportInput` when they consume fullscreen page/scroll keys, and set `blocked` metadata when waiting for an answer (standard `select`/`input` dialogs report `"question"` and `confirm` reports `"permission"` by default; pass `blockedKind` when that default is wrong); `ask-user`'s direct 1–9 choice shortcuts and `safety-guard`'s deliberate `y`/`n` decisions are intentional fixed-key exceptions.

## Repository layout

- `ask-user/index.ts` — registers the sequential, model-only `ask_user` tool. TUI mode uses a custom focus-aware component; RPC mode uses standard `select`/`input` dialogs; non-UI modes return an unavailable result instead of hanging.
- `safety-guard/` — intercepts built-in Bash and `bash_background` tool calls and asks for approval before risky commands. Command analysis is isolated in `guard.ts` and covered by `test.ts`.
- `llama-swap/` — registers and refreshes chat model catalogs for configured llama-swap instances.
- `background-bash/` — `bash_background`/`bash_output`/`bash_kill`/`bash_jobs` tools that run commands in the background and inject a turn-starting message on exit or on matching output. The process manager is isolated in `jobs.ts`.
- `LICENSE` — MIT license.

Pi auto-discovers top-level `*.ts` extensions and extension directories containing `index.ts` from this location. After changing extension code, reload Pi with `/reload` before interactive verification.

## Working conventions

- Inspect `git status` before editing. Preserve unrelated user changes and never restore or rewrite files merely because they are already modified or deleted.
- Read the relevant extension's source and `README.md` before changing behavior.
- Keep extensions focused and dependency-light. Do not add a root build system unless the task requires one.
- TypeScript is loaded directly by Pi through jiti; extension code does not need a compile step.
- Follow the existing style: tabs for indentation, semicolons, double quotes, and type-only imports where appropriate.
- Use `isToolCallEventType` to narrow built-in tool events.
- In `before_agent_start` handlers, branch on `event.messageType` before reading user-only `prompt` or `images`; Pi 1.2 also emits this event for custom-message runs.
- Tools that can invoke other tools must declare `reachesTools`; ordinary tools should omit it.
- Guard dialogs with `ctx.hasUI`; distinguish TUI-only custom components with `ctx.mode === "tui"`.
- Resolve the agent directory inside the extension factory or later, never in a module-level constant, so Pi's `--agent-dir` override is in effect.
- Start long-lived resources during session lifecycle events, not extension factory initialization, and clean them up in `session_shutdown`.
- Use TypeBox schemas for custom tool parameters. Keep Google compatibility requirements from Pi's docs in mind when adding enums.
- Use Pi's output truncation helpers for tools that can return large results. File-mutating custom tools must participate in `withFileMutationQueue`.
- Treat `render()` output as read-only, including output from child components and `super.render()`. Pi caches these arrays; copy before modifying and return a new array when the output changes.
- Components that draw a text cursor must use `CURSOR_MARKER` and `renderFakeCursor()` as documented; wrappers around `Editor` or `Input` must propagate focus.
- Update the extension's `README.md` whenever configuration, commands, safety policy, or setup behavior changes.
- Run `git diff --check` before finishing.

## Testing

There is no repository-wide test runner. Run checks relevant to the extension you changed.

### Safety guard

```bash
node safety-guard/test.ts
```

The safety guard is a conservative heuristic scanner, not a shell parser. Preserve these policy properties unless the user explicitly requests otherwise:

- Direct `rm`/`rmdir` with only static paths lexically beneath `/tmp` may run without approval.
- Dynamic paths, mixed targets, `/tmp` itself, and `rmdir -p` require approval.
- Privileged, wrapped, or path-qualified deletion forms remain guarded, even when their target is in `/tmp`.
- Unknown or mutating Git invocations require approval; known read-only Git operations do not.
- Alternate deletion, privilege escalation, recursive permission/ownership changes, and ACL changes require approval.
- Non-UI modes fail closed when approval would be required.
- `bash_background` commands are scanned and approved exactly like built-in `bash` commands.
- TUI approval requires a deliberate `y` after a pause in typing; Enter and typed-ahead keys must never approve. The fixed `y`/`n` decision keys are intentional; navigation and cancellation still honor the injected `KeybindingsManager`.

Add both positive and negative regression cases for scanner changes. Test harmless/nonexistent paths during interactive confirmation checks so accidental approval cannot damage data.

### Extension load checks

Validate that each factory still imports and registers against the installed Pi version without starting a session or making model/MCP calls:

```bash
pi --no-extensions --offline --list-models -e ./ask-user/index.ts
pi --no-extensions --offline --list-models -e ./safety-guard/index.ts
pi --no-extensions --offline --list-models -e ./llama-swap/index.ts
pi --no-extensions --offline --list-models -e ./background-bash/index.ts
```

All four extensions have integration tests that do not call models or MCP servers; see their READMEs for commands. Use `/reload` and exercise the affected tool interactively when practical. For `ask-user`, cover open-ended and multiple-choice paths, cancellation, custom responses, narrow rendering, remapped selection keys, RPC dialogs, and non-UI fallback.

## Finishing work

Summarize changed files and validation performed. Mention unrelated pre-existing working-tree changes only when useful to prevent confusion, and do not include secrets or local MCP configuration in output.
