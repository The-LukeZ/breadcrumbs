# breadcrumbs

A Claude Code mod that works like a better autocompact.

After every answered turn that did not [checkpoint](#checkpoints-long-requests-in-parts), breadcrumbs asks the model (a fork of the session, so it reads the prompt cache) to write a short progress entry and to judge whether the task is finished. The entry is appended to `.claude/breadcrumbs/PROGRESS.md` in the project root. When the model says the task is done, the conversation is cleared and replaced by the contents of `PROGRESS.md`, so the next task starts with an almost empty context that still knows what happened before.

Each `PROGRESS.md` records which session wrote it. When the session ends through `/clear` or by exiting (`/exit`, ctrl+c, ctrl+d), the file is renamed to `PROGRESS.<YYYYMMDD-HHMMSS>.md`. A session that ended any other way (a resume, a closed terminal) leaves its log in place, and the next session archives it before writing its first entry. Either way, each session starts a fresh log. The newest 20 archives are kept; older ones are deleted when a session starts.

The mod writes a `.gitignore` containing `*` into `.claude/breadcrumbs/`, so the logs stay out of git. Edit that file if you want them tracked; the mod creates it when it is missing.

## Checkpoints: long requests in parts

One big prompt ("read PLAN.md and implement it") runs as one long turn, and breadcrumbs only acts when a turn ends. So breadcrumbs gives the model a `Checkpoint` tool. The model calls it when it has finished a self-contained part of your request (a feature, a module, a fix with its tests) and is about to start the next one, or when the whole request is done. What a part is, the model judges from the work itself; you need no special prompt or plan format.

Models tend to forget a tool's description deep into a long turn, so breadcrumbs reminds it in two ways, both attached after a tool result on the main thread:

- every 8th tool call since the last checkpoint: call `Checkpoint` if a part is finished, otherwise carry on;
- right after the model writes that something is done ("done", "compiles", "tests pass", "next:", ...) and keeps calling tools: call `Checkpoint` now instead of starting the next part.

Short requests rarely see either.

A checkpoint call carries the entry: a title, a summary, `part` or `done`, and for `part` what comes next. breadcrumbs appends it to `PROGRESS.md` straight away, with no fork call. The model then ends its turn, and breadcrumbs:

1. clears the context to the log, with your original request pinned word for word above it, and
2. for `part`, sends a prompt of its own that starts the next part (`Continue with the next part: ...`).

The loop stops when:

- the model checkpoints `done`: the context is cleared, nothing more is sent;
- you send a prompt yourself, at the terminal or through Remote Control. One typed while the checkpoint turn still runs also keeps the context, so the model reads your message. Your prompt is pinned after the original one, so a correction or a "go on" never replaces what you first asked for;
- 25 parts in a row have been continued without a prompt from you (a toast says so; send any prompt to go on);
- the checkpoint turn was aborted or failed, or you press Esc on any turn while the next part waits: the entry stays, the context is kept;
- breadcrumbs is turned off, or the session is cleared or ends.

A background task finishing (a shell, an agent, a notification) only delays the clear and the next part until that turn ends; that turn gets its own entry, but only the checkpoint clears. Once a request is done (a `done` checkpoint or a finished task), your next prompt starts a new pinned request. Subagents can't checkpoint; their logging is unchanged. The tool is not offered in `-p` runs or while breadcrumbs is off. Turning breadcrumbs on mid-session may only offer the tool after the next compaction, since a conversation keeps the tools it started with until then.

## Install

At the prompt of a Claude Code session:

```
/plugin install breadcrumbs --marketplace The-LukeZ/breadcrumbs
```

Answer `y` to add the marketplace, then pick a scope:

- **user**: installed globally, active in every project.
- **project**: written to the project's `.claude/settings.json`, active for everyone working in that repository.
- **local**: this project only, for you alone (`.claude/settings.local.json`).

From a local clone instead of GitHub:

```
claude plugin marketplace add ./path/to/breadcrumbs
claude plugin install breadcrumbs@breadcrumbs --scope user      # global
claude plugin install breadcrumbs@breadcrumbs --scope project   # per project
```

## Turn it on or off

```
/breadcrumbs                 # show whether it runs here, and why
/breadcrumbs off             # off for this project
/breadcrumbs on --global     # on for every project (also -g)
/breadcrumbs reset           # drop this project's setting, fall back to global
/breadcrumbs reset --global  # drop the global setting, fall back to on
```

A project's own setting outranks the global one. With neither set, breadcrumbs is on. The settings live in the plugin's own store, not in your repo, and last across sessions. While off, turns are not logged and the context is never cleared; `/clear` still archives an existing `PROGRESS.md`.

## Develop

Uses [bun](https://bun.sh) for dev tooling. The mod itself has no runtime dependencies.

```
bun install
bun run check        # validate + test
bun run typecheck    # needs .claude-plugin/types/, which Claude Code writes the first time it loads the mod from this folder
claude --plugin-dir ./path/to/breadcrumbs
```

## Behaviour notes

- Aborted turns, errors and `-p` runs are not logged, except for a checkpoint the model wrote before the turn was aborted.
- A turn that called `Checkpoint` makes no fork call: the model wrote its entry already.
- Each subagent turn is logged without a model call: the files it changed, the commands it ran and the start of its report. The entry goes to the agent's own file, `.claude/breadcrumbs/agents/<sessionId>--<agentId>.md`. Once the agent is no longer running, the next main turn moves its entries into `PROGRESS.md`, ahead of the main entry. Logs left over are merged when the session ends, however it ends.
- A resumed subagent keeps its id. breadcrumbs stores the last transcript row it logged for each agent, so the new entry is marked `(resumed)` and lists only what the new run did. Workflow agents and the engine's own background forks are not logged; forked skills are, since they are listed as agents.
- If you send a new prompt before the clear runs, the context is kept and only the entry is logged. The same holds when you turn breadcrumbs off while an entry is being written. A `/clear` at that moment drops the entry, so it never lands in the new session's log.
- Clearing runs Claude Code's own compaction, with instructions that make the summary the log. The newest 10 entries go in full and older ones as titles only, so the summary stays short; `PROGRESS.md` itself keeps everything. `/compact` and automatic compaction are left alone.
- Two sessions working in the same project at the same time archive each other's log whenever they write. Entries never mix, but each session's log only holds its entries since the other one last wrote.
- The on/off setting is keyed by the project root. After `/cd` or in a worktree, the root differs, and so does the setting.
