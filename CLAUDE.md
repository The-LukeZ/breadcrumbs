# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Claude Code mod (plugin). All logic is in `hooks/register.ts`, loaded via `hooks/hooks.json`. No runtime dependencies; bun and prettier are dev tooling only. `README.md` describes user-facing behaviour in detail and must stay in sync with code changes.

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

`register(on)` wires these hooks, sharing one `State` object:

- `session.start`: registers the `/breadcrumbs` command, queues `prune` (housekeeping of emptied agent logs, old archives beyond 20, stale resume anchors).
- `turn.start`: counts main-thread turns (`mainTurns`), so a DONE from an older turn never compacts a newer one. Also sets `turnId` and `isRunning` for the main thread.
- `tool.list`: adds the `Checkpoint` tool (`withCheckpoint`) while interactive and enabled. The test kit cannot raise `tool.list`, so tests cover `withCheckpoint` and the `tool.call` refusals.
- `tool.call` (`Checkpoint`): refuses subagents, off, `-p` and bad input (`checkInput`); queues the entry (`checkpointEntry`) and sets `st.pending` for the current turn, the last call winning.
- `tool.call` (every other tool, main thread): adds `DONE_REMINDER` as `context` when `st.saidDone` is set, else `REMINDER` on every `REMIND_EVERY` (8)th call since the last checkpoint (`st.callsSinceCheckpoint`), while the tool is offered. Either reminder restarts the count; a Checkpoint call, a person's prompt and session end reset both.
- `turn.step` (main): reads text and tool chunks as they stream past, unchanged, and sets `st.saidDone` when `saysDone` (`DONE_WORDS` in the text, tool calls following, none of them Checkpoint).
- `prompt.submit`: a person's own prompt (`origin.kind` `composer` or `bridge`, not a slash command) appends to `st.requests` (pinned via `pinnedRequest`, emptied on DONE and session end), resets `st.continuations`, marks `st.pending` cancelled (kept so its turn still skips the fork) and, when delivered into a running turn, sets `st.spokenTurn` so a later checkpoint from that turn is born cancelled. The plugin's own continuations reach this hook too, with origin `plugin`, and are ignored.
- `turn.complete`: main thread clears `isRunning`. A turn that owns `st.pending` skips the fork: on `answer` and not cancelled the pending becomes ready, otherwise it is dropped. An aborted turn drops a ready pending (Esc stops the loop). Other turns queue `record` (log only, no DONE clear, while a ready pending waits) (fork model with `FORK_PROMPT`, `parseReply`, append to `PROGRESS.md`, on DONE call `$.session.compact` with `clearInstructions`). Subagent turns queue `recordAgent` (no model call; builds entry from transcript via `agentEntry`, writes to `agents/<sessionId>--<agentId>.md`). After any main turn, a ready `pending` queues `flushCheckpoint` (clear, then continuation for `part`).
- `session.end`: bumps `generation`, merges all agent logs, archives `PROGRESS.md` only on `clear` / `prompt_input_exit`.

Key invariants:

- All log writes go through `enqueue` (a serial promise queue). Keep it that way.
- Detached work checks `gen === st.generation` and the session id (`isCurrent`) before writing; work queued before a session end or `/clear` must be dropped.
- `PROGRESS.md` starts with a `<!-- breadcrumbs session <id> -->` header. `appendToLog` archives any log owned by a different session before writing.
- Agent logs merge into `PROGRESS.md` only once the agent is not in a `LIVE` status. Merged logs are emptied, not deleted (no shell needed); `prune` deletes empty ones later.
- Resumed agents: per-agent last-logged message uuid is stored under `seen:<sessionId>` in `$.store`, so only new rows are logged.
- Enabled setting lives in `$.store`: `enabled:project:<normRoot(root)>` outranks `enabled:global`; default on. `legacyKey` handles old un-normalised keys.
- A continuation is only submitted by `flushCheckpoint`: after a clear that was not skipped, with no turn running, generation and session id checked, fewer than `MAX_CONTINUATIONS` (25) in a row. A compaction that rejects keeps `pending` for the next turn end. Only person prompts cancel it; other turns only delay it.
- Hooks modules may pass `$` only to top-level functions (the loader checks this): keep helpers that take `$` outside `register`.
- Nothing is logged when `isInteractive` is false (`-p`, SDK) or turn reason is not `answer`, except a checkpoint entry, which is written at the tool call.

## Tests

`hooks/register.test.ts` builds an in-memory engine with `world(on, opts)` (fake fs, scripted fork reply, store, agent list, process.run behaviour, platform, compact result). Detached work is driven with `until(clock, predicate)`, which advances the mock clock. Paths from the engine are platform-shaped; tests normalise them with `norm`.
