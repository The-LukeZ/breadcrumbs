# breadcrumbs

A Claude Code mod that keeps a superpowers plan run going across context clears.

Running a plan with `superpowers:subagent-driven-development` or `superpowers:executing-plans` can fill the context long before the plan is done. Each finished task is already written to a ledger (`.superpowers/sdd/<plan>/progress.md`), so everything needed to go on is on disk. breadcrumbs clears the context between tasks and tells the model to pick up from the ledger. It writes no files: it only reads the ledger and the plan.

## What a plan run is

A plan run starts when the model calls the `Skill` tool for one of those two skills, or you type the skill as a slash command. A new call replaces the run. A run ends when the session ends or when its ledger disappears (the skill deletes its workspace after the final review).

breadcrumbs finds the ledger from the main thread's tool calls themselves, in this order:

1. A path ending in `.superpowers/sdd/<dir>/progress.md` named in the call. A named path always wins. For `Edit`, `Write`, `MultiEdit` and `NotebookEdit` the file path argument is read whole, so a path with spaces needs no quotes there; elsewhere it does.
2. Otherwise `progress.md` in the plan workspace: the last `.superpowers/sdd/<dir>` path any call of the run named in its arguments or output, such as the folder `sdd-workspace` prints or the brief path `task-start` prints. This is how `superpowers:executing-plans` is followed, whose `task-done` output names no path.
3. Otherwise nothing arms.

Once the run has its ledger, it keeps it: a call that names another ledger, a ledger whose first line names a different plan, or another workspace is ignored.

Relative paths are read against the project root. On Windows a Git Bash path like `/c/Users/...` is read as `C:/Users/...`.

## When it clears

1. A tool call mentions a line `Task N: complete`, and the ledger really has that line. The ledger is the proof; the model's words alone arm nothing.
2. The context holds 100,000 tokens or more. This applies to the last task too.
3. breadcrumbs adds a note to that tool result and refuses every further main-thread tool call in the turn, so the model ends its turn.
4. When the turn ends with an answer, breadcrumbs waits while any subagent is pending, running or waiting (an idle one does not hold it), then runs Claude Code's own compaction.

The summary is a few fixed lines: the skill, the plan, the ledger, the last completed task, and "read the ledger and `git log`, then continue with the next task" (after the last task: run the skill's final review). Then breadcrumbs sends a prompt that says the same. It does not invoke the skill again, because Claude Code re-attaches invoked skills after compaction.

Below 100,000 tokens nothing happens. `/compact` and automatic compaction are left alone.

## When it stops

- You send a prompt, at the terminal or through Remote Control: the clear is dropped, and a prompt typed into the armed turn also lets tool calls through again.
- You press Esc on the armed turn: the clear is dropped.
- Another hook vetoes the compaction (a toast says so): the clear is dropped, not tried again; the next ledgered task arms anew.
- A clear held by a running subagent is dropped when a later turn makes a main-thread tool call, so it never lands in the middle of the next task; the next ledgered task arms anew. A turn that only answers (say, the subagent's notification) keeps it held.
- The compaction is rejected because a turn is running: the clear stays armed for the next turn end.
- 25 continuations in a row ran without a prompt from you (a toast says so; any prompt starts the count again).
- The session ends, the ledger vanishes, or breadcrumbs is off.

The on/off setting is keyed by the project root, so after `/cd` or in a worktree it can differ.

Not covered: other sessions, and subagents (their ledger lines arm nothing). `-p` and SDK runs do nothing.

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
/breadcrumbs                 # show whether it runs here, why, and the plan run (also: status)
/breadcrumbs off             # off for this project
/breadcrumbs on --global     # on for every project (also -g)
/breadcrumbs reset           # drop this project's setting, fall back to global
/breadcrumbs reset --global  # drop the global setting, fall back to on
```

A project's own setting outranks the global one. With neither set, breadcrumbs is on. The settings live in the plugin's own store, not in your repo, and last across sessions. While off, nothing is armed and the context is never cleared.

## Develop

Uses [bun](https://bun.sh) for dev tooling. The mod itself has no runtime dependencies.

```
bun install
bun run check        # format:check + validate + test
bun run typecheck    # needs .claude-plugin/types/, which Claude Code writes the first time it loads the mod from this folder
claude --plugin-dir ./path/to/breadcrumbs
```
