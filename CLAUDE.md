# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Claude Code mod (plugin) that companions superpowers plan runs: it clears the context after a ledgered task once the context is large, and continues from the ledger. All logic is in `hooks/register.ts`, loaded via `hooks/hooks.json`. No runtime dependencies; bun and prettier are dev tooling only. `README.md` describes user-facing behaviour in detail and must stay in sync with code changes.

## Commands

```
bun install
bun run check        # format:check + validate + test (run before committing)
bun run test         # claude plugin test . : runs every *.test.ts in a child process of the claude binary
bun run validate     # claude plugin validate .
bun run typecheck    # needs .claude-plugin/types/ (gitignored), written by Claude Code on first load of the mod from this folder
bun run format       # prettier, printWidth 120, LF endings
claude --plugin-dir .   # run the mod live
```

`claude plugin test [dir]` has no name filter; it runs every test file under `dir`.

Types (`EngineInterface`, `Register`, `AgentInfo`, `SessionMessage`) come from the `claude-code` module; the test kit (`test`, `expect`, `mock`, `Engine`, `MockClock`) from `claude-code/testing`. Both are provided by the claude binary, not npm.

## Architecture

`register(on)` wires these hooks, sharing one `State` object: `run` (skill, ledger, plan, `lastTask` = the plan's highest `### Task N:`, `done` = confirmed task numbers), `armed` (the pending clear), `generation`, `queue`, `isInteractive`, `turnId`, `isRunning`, `continuations`.

- `session.start`: records `isInteractive`, registers the `/breadcrumbs` command.
- `command.run` (`breadcrumbs`): `runCommand($, args, st.run)`; `status` prints on/off, the source, the plan run (or "No plan run.") and `THRESHOLD`.
- `prompt.submit`: a slash command for a plan skill starts a run. A person's own prompt (`origin.kind` `composer` or `bridge`, not a command) resets `continuations` and marks `armed` cancelled. The plugin's own continuations arrive with origin `plugin` and are ignored.
- `tool.call` (main thread only, subagents pass): while `armed` belongs to the current turn and is not ready, denies with `endTurnNote`. A `Skill` call for a plan skill starts a run. After `next`, when a run exists, the call is interactive and enabled, `onLedgerCall` scans `callText` (the call's string arguments, then its output) for `Task N: complete` lines, finds the ledger (`findLedger`: a `progress.md` path in the call, else `sdd-workspace` via `bash` in the session root for `task-done` calls, else the last ledger seen; relative paths resolve against the session root), confirms the line in the ledger, records `done`, and at `THRESHOLD` (100000) context tokens sets `armed` and adds `endTurnNote` to the result as `context`. `isFinal` is set when the task is the plan's last.
- `turn.start`: main thread sets `turnId` and `isRunning`.
- `turn.complete` (main): clears `isRunning`. The armed turn becomes ready on `answer` unless cancelled, otherwise `armed` is dropped; an aborted turn drops a ready `armed` (Esc). A run whose ledger no longer exists ends. A ready `armed` queues `flushClear`.
- `flushClear`: waits while a turn runs or any subagent is `pending`, `running` or `waiting` (`LIVE`; idle does not hold). Compacts with `clearInstructions`; a rejected compaction keeps `armed` for the next turn end, a skip toasts and disarms. Then submits `continuationPrompt` (not re-invoking the skill: Claude Code re-attaches invoked skills after compaction), at most `MAX_CONTINUATIONS` (25) in a row.
- `session.end`: bumps `generation`, resets `continuations`, drops `run` and `armed`.

Key invariants:

- All detached work goes through `enqueue` (a serial promise queue). Keep it that way.
- `flushClear` checks `gen === st.generation` and the session id (`isCurrent`) before and after compacting; work queued before a session end or `/clear` is dropped.
- A clear needs a ledger line that is really in the ledger file; the model's words alone arm nothing.
- Only a person's prompt cancels `armed`; other turns only delay it.
- Hooks modules may pass `$` only to top-level functions (the loader checks this): keep helpers that take `$` outside `register`, including `runCommand`.
- Nothing arms when `isInteractive` is false (`-p`, SDK) or breadcrumbs is off. Subagent tool calls never arm or deny.
- Enabled setting lives in `$.store`: `enabled:project:<normRoot(root)>` outranks `enabled:global`; default on. `legacyKey` handles old un-normalised keys.
- breadcrumbs writes no files; the ledger and plan are only read.

## Tests

`hooks/register.test.ts` builds an in-memory engine with `world(on, opts)` and returns `files` (fake fs), `compactions`, `submits` (the plugin's own continuations), `runs` (process.run argv), `out` (the text the base tool call returns, set by `bash()`) and `toasts`. Options: `store`, `agents`, `run` (`fail`, `ok`, `reject` for `sdd-workspace`), `compact` (`ok`, `skip`, `reject`), `tokens` (context size), `workspace` (what `sdd-workspace` prints), `usage`. `planWorld` adds a plan and a ledger. Helpers: `plan()` (a Skill call that starts a run), `bash()` (a Bash call with given output), `slash()` (runs `/breadcrumbs`), `until(clock, predicate)` (advances the mock clock for detached work), `norm` (engine paths are platform-shaped; tests normalise them).
