# breadcrumbs

A Claude Code mod that works like a better autocompact.

After every answered turn, breadcrumbs asks the model (a fork of the session, so it reads the prompt cache) to write a short progress entry and to judge whether the task is finished. The entry is appended to `.claude/breadcrumbs/PROGRESS.md` in the project root. When the model says the task is done, the conversation is cleared and replaced by the contents of `PROGRESS.md`, so the next task starts with an almost empty context that still knows what happened before.

When the session ends through `/clear` or by exiting (`/exit`, ctrl+c, ctrl+d), `PROGRESS.md` is renamed to `PROGRESS.<YYYYMMDD-HHMMSS>.md`, so the next session starts a fresh log.

The mod writes a `.gitignore` containing `*` into `.claude/breadcrumbs/`, so the logs stay out of git. Delete or edit that file if you want them tracked; the mod only creates it when it is missing.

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

- Subagent turns, aborted turns and errors are not logged.
- If you send a new prompt before the clear runs, the context is kept and only the entry is logged.
- Clearing runs Claude Code's own compaction, with instructions that make the summary the contents of `PROGRESS.md`. `/compact` and automatic compaction are left alone.
