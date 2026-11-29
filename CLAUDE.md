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

`register(on)` wires these hooks, sharing one `State` object: `run` (skill, `workspace` = the plan workspace folder, ledger, plan, `lastTask` = the plan's highest `### Task N:`, `done` = confirmed task numbers), `armed` (the pending clear), `generation`, `queue`, `isInteractive`, `turnId`, `isRunning`, `turnCalls` (main-thread tool calls in the current turn), `continuations`.

- `session.start`: records `isInteractive`, registers the `/breadcrumbs` command.
- `command.run` (`breadcrumbs`): `runCommand($, args, st.run)`; `status` prints on/off, the source, the plan run (or "No plan run.") and `THRESHOLD`.
- `prompt.submit`: a slash command for a plan skill starts a run. A person's own prompt (`origin.kind` `composer` or `bridge`, not a command) resets `continuations` and marks `armed` cancelled. The plugin's own continuations arrive with origin `plugin` and are ignored.
- `tool.call` (main thread only, subagents pass): counts `turnCalls`. While `armed` belongs to the current turn and is not ready, denies with `endTurnNote`. A `Skill` call for a plan skill starts a run. After `next`, when a run exists, the call is interactive and enabled, `onLedgerCall` reads `callText` (the call's string arguments, then its output). `noteWorkspace` records `run.workspace` from a `.superpowers/sdd/<dir>` path in it (`workspaceIn`; for file tools the `file_path` via `filePathOf`), only while `run.ledger` is unset. Then for new `Task N: complete` lines `findLedger` picks the ledger: a file tool's `file_path` ending in `progress.md`, else a `progress.md` path in the text (`ledgerPathIn`), else `${run.workspace}/progress.md`, else none. There is no `process.run`: the ledger is never asked of `sdd-workspace`. Once `run.ledger` is set, a different ledger file, or a ledger whose header plan differs from `run.plan`, is ignored. The line must be in the ledger; `done` is recorded, `run.workspace` follows the ledger's folder, and at `THRESHOLD` (100000) context tokens `armed` is set and `endTurnNote` added to the result as `context`. `isFinal` is set when the task is the plan's last. Paths go through `absolute`: relative ones resolve against the session root, and on Windows (`$.session.info().platform`) `/c/...` becomes `C:/...`.
- `turn.start`: main thread sets `turnId`, `isRunning`, and resets `turnCalls`.
- `turn.complete` (main): clears `isRunning`. The armed turn becomes ready on `answer` unless cancelled, otherwise `armed` is dropped. A later turn drops a ready `armed` when it was aborted (Esc) or made a main-thread tool call (`turnCalls > 0`), so a clear held by a live subagent never lands mid-task; a turn without tool calls keeps it. A run whose ledger no longer exists ends. A ready `armed` queues `flushClear` (its rejection caught).
- `flushClear`: waits while a turn runs or any subagent is `pending`, `running` or `waiting` (`LIVE`; idle does not hold). Compacts with `clearInstructions`; a rejected compaction keeps `armed` for the next turn end, a skip toasts and disarms. Then submits `continuationPrompt` (not re-invoking the skill: Claude Code re-attaches invoked skills after compaction), at most `MAX_CONTINUATIONS` (25) in a row.
- `session.end`: bumps `generation`, resets `continuations`, drops `run` and `armed`.

Key invariants:

- All detached work goes through `enqueue` (a serial promise queue). Keep it that way.
- `flushClear` checks `gen === st.generation` and the session id (`isCurrent`) before and after compacting; work queued before a session end or `/clear` is dropped.
- A clear needs a ledger line that is really in the ledger file; the model's words alone arm nothing.
- Only a person's prompt, Esc, a vetoed compaction or a later turn with main-thread tool calls drops `armed`; other turns only delay it.
- Hooks modules may pass `$` only to top-level functions (the loader checks this): keep helpers that take `$` outside `register`, including `runCommand`.
- Nothing arms when `isInteractive` is false (`-p`, SDK) or breadcrumbs is off. Subagent tool calls never arm or deny.
- Enabled setting lives in `$.store`: `enabled:project:<normRoot(root)>` outranks `enabled:global`; default on. `legacyKey` handles old un-normalised keys.
- breadcrumbs writes no files; the ledger and plan are only read.

## Tests

`hooks/register.test.ts` builds an in-memory engine with `world(on, opts)` and returns `files` (fake fs), `compactions`, `submits` (the plugin's own continuations), `out` (the text the base tool call returns, set by `bash()`) and `toasts`. Options (read at every call, so a test may change them midway): `store`, `agents`, `compact` (`ok`, `skip`, `reject`), `tokens` (context size), `usage` (`throw`), `platform` (`windows` or `linux`, the default, for `$.session.info()`), `id` (`throw` makes `$.session.id()` throw). `planWorld` adds a plan and a ledger. Helpers: `plan()` (a Skill call that starts a run), `bash()` (a Bash call with given output), `slash()` (runs `/breadcrumbs`), `until(clock, predicate)` (advances the mock clock for detached work), `norm` (engine paths are platform-shaped; tests normalise them).
