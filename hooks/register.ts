import type { Register, EngineInterface, SessionMessage, AgentInfo } from "claude-code";

const DIR = ".claude/breadcrumbs";
const FILE = "PROGRESS.md";
/** Subfolder of DIR where each subagent keeps its own log until it is merged. */
const AGENTS = "agents";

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
  return { dir, file: `${dir}/${FILE}`, ignore: `${dir}/.gitignore`, agents: `${dir}/${AGENTS}` };
};

/** Deletes `name` in `dir`; where the shell cannot, empties it, and empty logs count as absent. */
const removeFile = async ($: EngineInterface, dir: string, name: string) => {
  const { platform } = await $.session.info();
  const argv = platform === "windows" ? ["cmd", "/d", "/c", "del", "/q", name] : ["rm", "-f", name];
  const { exitCode } = await $.process.run(argv, { cwd: dir, timeoutMs: 1000 });
  if (exitCode !== 0) await $.fs.write(`${dir}/${name}`, "");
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

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const MAX_COMMANDS = 8;
const MAX_REPORT = 600;

/** One line of at most `max` characters, whitespace collapsed. */
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Builds a subagent's log entry from its own transcript and final report, with
 * no model call: the files it changed, the commands it ran, the report's start.
 */
export const agentEntry = (
  agent: Pick<AgentInfo, "type" | "description">,
  messages: readonly SessionMessage[],
  answer: string,
  isResumed = false,
) => {
  const files = new Set<string>();
  const commands = new Set<string>();
  for (const use of messages.flatMap((m) => m.toolUses)) {
    const path = use.input.file_path ?? use.input.notebook_path;
    if (FILE_TOOLS.has(use.tool) && typeof path === "string") files.add(path);
    if (SHELL_TOOLS.has(use.tool) && typeof use.input.command === "string")
      commands.add(oneLine(use.input.command, 120));
  }
  const ran = [...commands];
  const lines = [
    files.size > 0 ? `- changed: ${[...files].join(", ")}` : "",
    ran.length > 0
      ? `- ran: ${ran
          .slice(0, MAX_COMMANDS)
          .map((c) => `\`${c}\``)
          .join("; ")}${ran.length > MAX_COMMANDS ? ` (+${ran.length - MAX_COMMANDS} more)` : ""}`
      : "",
    answer.trim() !== "" ? `- report: ${oneLine(answer, MAX_REPORT)}` : "",
  ].filter(Boolean);
  const title = `subagent ${agent.type}${isResumed ? " (resumed)" : ""}: ${agent.description || "(no description)"}`;
  return `\n## ${human()} · ${title}\n\n${lines.join("\n") || "- (no details)"}\n`;
};

/** A subagent's log file name: its id, made safe for every file system. */
const agentFile = (agentId: string) => `${agentId.replace(/[^\w.-]/g, "_")}.md`;

/** Appends a finished subagent turn to that agent's own log, `agents/<id>.md`. */
/** Per agent, the uuid of the newest transcript row already logged. Lives as long as the hooks module. */
const lastSeen = new Map<string, string>();

const recordAgent = async ($: EngineInterface, agentId: string, answer: string) => {
  try {
    // workflow agents and the engine's own forks carry ids no list names: skip them
    const agent = (await $.agent.list()).find((a) => a.id === agentId);
    if (agent === undefined) return;
    // A resumed agent (SendMessage to it, or a respawn by id) keeps its id and
    // transcript: read only the rows after the last turn logged, so earlier
    // runs' files and commands are not listed again.
    const seen = lastSeen.get(agentId);
    let found = await $.session.messages(seen === undefined ? { agentId, last: 4096 } : { agentId, after: seen });
    // the anchor row is gone (the agent compacted): fall back to the newest rows
    if ("deny" in found && seen !== undefined) found = await $.session.messages({ agentId, last: 50 });
    const messages = "deny" in found ? [] : found;
    const newest = messages.at(-1)?.uuid;
    if (newest !== undefined) lastSeen.set(agentId, newest);
    const { ignore, agents } = await paths($);
    if (!(await $.fs.exists(ignore))) await $.fs.write(ignore, "*\n");
    const file = `${agents}/${agentFile(agentId)}`;
    const prev = (await $.fs.exists(file)) ? await $.fs.read(file) : "";
    await $.fs.write(file, prev + agentEntry(agent, messages, answer, seen !== undefined));
  } catch (err) {
    $.ui.toast(`breadcrumbs: subagent not logged (${err instanceof Error ? err.message : String(err)})`);
  }
};

/** Agents whose loop may still take another turn: their log stays apart. */
const LIVE = new Set<AgentInfo["status"]>(["pending", "running", "waiting", "idle"]);

/**
 * Moves the logs of subagents that are done into PROGRESS.md and deletes them.
 * With `isAll`, every log goes, live agents' too: the session is ending.
 */
export const mergeAgents = async ($: EngineInterface, isAll = false) => {
  const { file, agents } = await paths($);
  if (!(await $.fs.exists(agents))) return;
  const live = isAll
    ? new Set<string>()
    : new Set((await $.agent.list()).filter((a) => LIVE.has(a.status)).map((a) => agentFile(a.id)));
  const logs = (await $.fs.list(agents)).filter(
    (f) => f.kind === "file" && f.name.endsWith(".md") && !live.has(f.name),
  );
  // oldest first, so the merged entries keep the order they happened in
  logs.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let merged = "";
  for (const log of logs) {
    const text = (await $.fs.read(`${agents}/${log.name}`)).trim();
    if (text !== "") merged += `\n${text}\n`;
  }
  if (merged !== "") {
    const prev = (await $.fs.exists(file)) ? await $.fs.read(file) : "# Progress\n";
    await $.fs.write(file, prev.trimEnd() + "\n" + merged);
  }
  for (const log of logs) await removeFile($, agents, log.name);
};

const record = async ($: EngineInterface) => {
  $.ui.status("breadcrumbs: writing progress");
  try {
    // finished subagents first, so the main entry and any clear include them
    await mergeAgents($);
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
    if (e.reason === "answer" && (await resolveEnabled($)).isEnabled) {
      // Detached so the turn ends first; the fork and the compaction run after it.
      if (e.agentId === undefined) void record($);
      else void recordAgent($, e.agentId, e.answer);
    }
    return result;
  });

  on("session.end", async ($, e, next) => {
    if (e.reason === "clear" || e.reason === "prompt_input_exit") {
      try {
        // subagent logs left over go into PROGRESS.md before it is archived
        await mergeAgents($, true);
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
