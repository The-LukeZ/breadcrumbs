import type { Register, EngineInterface } from "claude-code";

const DIR = ".claude/breadcrumbs";
const FILE = "PROGRESS.md";

const FORK_PROMPT = `You are writing a progress log entry for the conversation above. You have no tools. Answer straight away, without thinking it over.

First decide whether the user's current task is finished (DONE) or still under way or waiting on the user (CONTINUE). Choose DONE only when the work the user asked for is complete and nothing from it is pending.

Reply in exactly this format and nothing else:

STATUS: DONE or CONTINUE
TITLE: one line naming the task
- what was done in the latest turn (files, commands, results)
- decisions made and why, if any
- open items or next steps, if any

Use at most 8 bullets. Be concrete: name files, functions and values. Write it so a fresh session with no other context can carry on.`;

/** Local time as parts, zero-padded: no date library needed for two fixed formats. */
const parts = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    y: d.getFullYear(),
    mo: p(d.getMonth() + 1),
    d: p(d.getDate()),
    h: p(d.getHours()),
    mi: p(d.getMinutes()),
    s: p(d.getSeconds()),
  };
};
/** Filename-safe: 20261129-143005. */
const stamp = () => {
  const t = parts();
  return `${t.y}${t.mo}${t.d}-${t.h}${t.mi}${t.s}`;
};
/** For entry headings: 2026-11-29 14:30. */
const human = () => {
  const t = parts();
  return `${t.y}-${t.mo}-${t.d} ${t.h}:${t.mi}`;
};

/**
 * What core's summarizer is told when a task is done. A plugin's own hooks never
 * see the ops it calls, so breadcrumbs cannot answer its own $.session.compact;
 * it hands core the log as the summary to write instead.
 */
export const clearInstructions = (
  progress: string,
) => `The task is finished, and the conversation is being cleared. Do not summarize the conversation. Your summary must be the progress log below, reproduced verbatim, followed by one line: "Context cleared by breadcrumbs after a finished task; the log above is the session history (${DIR}/${FILE})." Add nothing else.

<progress-log>
${progress}
</progress-log>`;

const paths = async ($: EngineInterface) => {
  const dir = `${await $.session.root()}/${DIR}`;
  return { dir, file: `${dir}/${FILE}`, ignore: `${dir}/.gitignore` };
};

const readProgress = async ($: EngineInterface): Promise<string> => {
  const { file } = await paths($);
  if (!(await $.fs.exists(file))) return "";
  return (await $.fs.read(file)).trim();
};

/** Parses the fork's reply into its status and the entry body. */
export const parseReply = (text: string): { isDone: boolean; title: string; body: string } => {
  const lines = text.trim().split(/\r?\n/);
  let isDone = false;
  let title = "Progress";
  const body: string[] = [];
  for (const line of lines) {
    const status = line.match(/^\s*\**STATUS\**:\s*\**\s*(DONE|CONTINUE)/i);
    if (status) {
      isDone = (status[1] ?? "").toUpperCase() === "DONE";
      continue;
    }
    const t = line.match(/^\s*\**TITLE\**:\s*(.+)$/i);
    if (t) {
      title = (t[1] ?? "").replace(/\*+/g, "").trim();
      continue;
    }
    if (line.trim() !== "") body.push(line.trimEnd());
  }
  return { isDone, title, body: body.join("\n") };
};

const appendEntry = async ($: EngineInterface, title: string, body: string, isDone: boolean) => {
  const { file, ignore } = await paths($);
  if (!(await $.fs.exists(ignore))) await $.fs.write(ignore, "*\n");
  const prev = (await $.fs.exists(file)) ? await $.fs.read(file) : "# Progress\n";
  const entry = `\n## ${human()} · ${isDone ? "DONE" : "in progress"} · ${title}\n\n${body}\n`;
  await $.fs.write(file, prev.trimEnd() + "\n" + entry);
};

const record = async ($: EngineInterface) => {
  $.ui.status("breadcrumbs: writing progress");
  try {
    const reply = await $.model.fork({ prompt: FORK_PROMPT });
    if (!reply.isAnswered) {
      if (reply.reason !== "nothing-to-fork") $.ui.toast(`breadcrumbs: no summary (${reply.reason})`);
      return;
    }
    const { isDone, title, body } = parseReply(reply.text);
    await appendEntry($, title, body || "- (no details)", isDone);
    if (!isDone) return;
    try {
      const compacted = await $.session.compact({ instructions: clearInstructions(await readProgress($)) });
      if (compacted.skip !== undefined) $.ui.toast(`breadcrumbs: logged, context kept (${compacted.skip})`);
      else $.ui.toast(`breadcrumbs: "${title}" done, context cleared to PROGRESS.md`);
    } catch (err) {
      // rejects while a turn runs: a new prompt already started, so leave its context alone
      const why = err instanceof Error ? err.message : String(err);
      $.ui.toast(`breadcrumbs: logged, context kept (${why})`);
    }
  } catch (err) {
    $.ui.toast(`breadcrumbs: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    $.ui.status(undefined);
  }
};

/** Where an on/off setting came from, most specific first. */
type Source = "project" | "global" | "default";

const GLOBAL_KEY = "enabled:global";
const projectKey = (root: string) => `enabled:project:${root}`;

/** Whether breadcrumbs runs here: the project's setting, else the global one, else on. */
export const resolveEnabled = async ($: EngineInterface): Promise<{ isEnabled: boolean; source: Source }> => {
  const project = await $.store.get(projectKey(await $.session.root()));
  if (typeof project === "boolean") return { isEnabled: project, source: "project" };
  const global = await $.store.get(GLOBAL_KEY);
  if (typeof global === "boolean") return { isEnabled: global, source: "global" };
  return { isEnabled: true, source: "default" };
};

const USAGE = "Usage: /breadcrumbs [on|off|reset|status] [--global]";

/** Runs `/breadcrumbs <args>` and returns the line it prints. */
export const runCommand = async ($: EngineInterface, args: string): Promise<string> => {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const isGlobal = words.includes("--global") || words.includes("-g");
  const action = words.find((w) => !w.startsWith("-")) ?? "status";
  const root = await $.session.root();
  const key = isGlobal ? GLOBAL_KEY : projectKey(root);
  const scope = isGlobal ? "globally" : `for ${root}`;

  if (action === "on" || action === "off") {
    await $.store.set(key, action === "on");
  } else if (action === "reset") {
    await $.store.delete(key);
  } else if (action !== "status") {
    return USAGE;
  }

  const { isEnabled, source } = await resolveEnabled($);
  const now = `breadcrumbs is ${isEnabled ? "on" : "off"} here (${source === "default" ? "default" : `${source} setting`})`;
  if (action === "status") return now;
  const did = action === "reset" ? `Cleared the setting ${scope}` : `Turned ${action} ${scope}`;
  // a project setting outranks the global one: say so when it hides this change
  const shadowed = isGlobal && source === "project" ? "; this project's own setting still applies" : "";
  return `${did}. ${now}${shadowed}.`;
};

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "breadcrumbs",
      description: "Turn breadcrumbs on or off for this project, or with --global for all projects",
      argumentHint: "[on|off|reset|status] [--global]",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "breadcrumbs" }, async ($, e) => ({ text: await runCommand($, e.args) }));

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId === undefined && e.reason === "answer" && (await resolveEnabled($)).isEnabled) {
      // Detached so the turn ends first; the fork and the compaction run after it.
      void record($);
    }
    return result;
  });

  on("session.end", async ($, e, next) => {
    if (e.reason === "clear" || e.reason === "prompt_input_exit") {
      try {
        const { dir, file } = await paths($);
        if (await $.fs.exists(file)) {
          const name = `PROGRESS.${stamp()}.md`;
          const { platform } = await $.session.info();
          const argv = platform === "windows" ? ["cmd", "/d", "/c", "move", "/Y", FILE, name] : ["mv", FILE, name];
          const { exitCode } = await $.process.run(argv, { cwd: dir, timeoutMs: 1000 });
          if (exitCode !== 0) {
            // fallback: copy, then empty the original
            await $.fs.write(`${dir}/${name}`, await $.fs.read(file));
            await $.fs.write(file, "");
          }
        }
      } catch {
        // the end of the session goes on regardless
      }
    }
    return next(e);
  });
};
