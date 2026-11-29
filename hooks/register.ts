import type { Register, EngineInterface, SessionMessage, AgentInfo, ToolInfo } from "claude-code";

const DIR = ".claude/breadcrumbs";
const FILE = "PROGRESS.md";
/** Subfolder of DIR where each subagent keeps its own log until it is merged. */
const AGENTS = "agents";
/** How many entries a clear hands over in full; older ones go as titles only. */
const KEEP_ENTRIES = 10;
/** How many archived logs are kept; older ones are deleted at session start. */
const KEEP_ARCHIVES = 20;
/** Age after which another session's leftover agent log and resume anchors are dropped. */
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

const FORK_PROMPT = `You are writing a progress log entry for the conversation above. You have no tools. Answer straight away, without thinking it over.

First decide whether the user's current task is finished (DONE) or still under way or waiting on the user (CONTINUE). Choose DONE only when the work the user asked for is complete and nothing from it is pending.

Reply in exactly this format and nothing else:

STATUS: DONE or CONTINUE
TITLE: one line naming the task
- what was done in the latest turn (files, commands, results)
- decisions made and why, if any
- open items or next steps, if any

Use at most 8 bullets. Be concrete: name files, functions and values. Write it so a fresh session with no other context can carry on.`;

/** Automatic continuations in a row; only a person's own prompt starts the count again. */
const MAX_CONTINUATIONS = 25;

/** The plugin's prompt that starts the next part once the context is cleared. */
export const continuationPrompt = (next: string) =>
  `Continue with the next part: ${next}\nThe original request and the progress log above are your history. Call Checkpoint when this part is done, with status "done" once the whole original request is finished.`;

/** Main-thread tool calls between reminders to checkpoint. */
const REMIND_EVERY = 8;
/** Added after a tool result: the description alone is read once and then ignored on long turns. */
export const REMINDER = `breadcrumbs: ${REMIND_EVERY} tool calls since the last checkpoint. Is a self-contained part of the original request finished (it builds, its tests pass, or you are about to start on the next area)? Then call Checkpoint now and end your turn. Only if you are in the middle of a part, carry on.`;
/** Added to the next tool result after the model wrote that something is done and kept working. */
export const DONE_REMINDER =
  "breadcrumbs: you just wrote that something is done while moving on. If that finished a part of the original request, call Checkpoint now (status part, next: what you named) and end your turn instead of starting the next part.";
/** Words a model uses when it closes a piece of work and moves on. */
const DONE_WORDS =
  /\b(done|finished|complete[ds]?|compiles|builds|passing|pass(es)?|works|ready|implemented|in place)\b|\bnext:|\bmoving on\b|\bcontinu(e|ing) with\b|\bnow (on to|for)\b/i;

/** True when a step's text closes a piece of work while its tool calls carry on. */
export const saysDone = (answer: string, tools: readonly string[]) =>
  tools.length > 0 && !tools.includes(CHECKPOINT) && DONE_WORDS.test(answer);

/** The tool the model calls at the end of each self-contained part of a request. */
export const CHECKPOINT = "Checkpoint";
export const CHECKPOINT_RESULT =
  "Logged. End your turn now with one short line; the context will be cleared to the progress log and you will be prompted to continue.";
const CHECKPOINT_SPEC: ToolInfo = {
  name: CHECKPOINT,
  description:
    "Call this when you have finished a self-contained part of a larger request and are about to start on the next part, or when the whole request is finished. A part is a unit of work that could be reviewed on its own: a feature, a module, a fix with its tests, a research question answered. Do not call it for small single-step requests or while waiting on the user. After calling it, end your turn with one short line; the context will be cleared to the progress log and you will be prompted to continue with `next`. Put everything the next part needs into `summary` and `next`; judge part or done against the original request.",
  mcp: false,
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "One line naming the part just finished." },
      summary: {
        type: "string",
        description:
          "Bullets: what was done (files, commands, results), decisions and why, open items. Written so a fresh session with no other context can carry on.",
      },
      status: {
        type: "string",
        enum: ["part", "done"],
        description: "part: more of the original request remains. done: the whole request is finished.",
      },
      next: {
        type: "string",
        description: "Required for part: what the next part is, concretely enough to start on it from the log alone.",
      },
    },
    required: ["title", "summary", "status"],
  },
};

/** The pool with the Checkpoint tool in it while it is offered, and without it otherwise. */
export const withCheckpoint = (tools: readonly ToolInfo[], isOffered: boolean): ToolInfo[] => {
  const rest = tools.filter((t) => t.name !== CHECKPOINT);
  return isOffered ? [...rest, CHECKPOINT_SPEC] : rest;
};

type CheckpointInput = { title: string; summary: string; status: "part" | "done"; next?: string };

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Why a Checkpoint call's input is refused, naming the field; undefined when it is valid. */
export const checkInput = (e: unknown): string | undefined => {
  const i = (e ?? {}) as Record<string, unknown>;
  if (!isText(i.title)) return "Checkpoint needs a non-empty `title`.";
  if (!isText(i.summary)) return "Checkpoint needs a non-empty `summary`.";
  if (i.status !== "part" && i.status !== "done") return 'Checkpoint needs `status` "part" or "done".';
  if (i.status === "part" && !isText(i.next))
    return 'Checkpoint with `status` "part" needs `next`: what the next part is.';
  return undefined;
};

/** A checkpoint's log entry, in the same shape as the fork's. */
export const checkpointEntry = (c: CheckpointInput) =>
  `\n## ${human()} · ${c.status === "done" ? "DONE" : "part"} · ${c.title.trim()}\n\n${c.summary.trim()}\n` +
  (c.status === "part" ? `- next: ${(c.next ?? "").trim()}\n` : "");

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

/** Marks which session a PROGRESS.md belongs to. */
const header = (sessionId: string) => `<!-- breadcrumbs session ${sessionId} -->`;
const HEADER_RE = /<!-- breadcrumbs session (\S+) -->\r?\n?/;
export const logSession = (text: string) => text.match(HEADER_RE)?.[1];

/** Made safe for a file name on every file system. */
const safe = (s: string) => s.replace(/[^\w.-]/g, "_");

/**
 * The log as a clear hands it over: no session marker, the newest entries in
 * full, older ones reduced to their headings so the summary stays short.
 */
export const trimLog = (log: string, keep = KEEP_ENTRIES) => {
  const text = log.replace(HEADER_RE, "").trim();
  const chunks = text.split(/\n(?=## )/);
  const head = chunks[0]?.startsWith("## ") ? "" : (chunks.shift() ?? "");
  if (chunks.length <= keep) return text;
  const older = chunks.slice(0, -keep).map((c) => `- ${(c.split("\n")[0] ?? "").replace(/^## /, "")}`);
  const summary = `## Earlier entries (titles only; full text in ${DIR}/${FILE})\n\n${older.join("\n")}`;
  return [head, summary, ...chunks.slice(-keep).map((c) => c.trim())].filter(Boolean).join("\n\n");
};

/**
 * What core's summarizer is told when a task or a part of one is done. A plugin's
 * own hooks never see the ops it calls, so breadcrumbs cannot answer its own
 * $.session.compact; it hands core the log as the summary to write instead.
 * A non-blank `request` (the person's own last prompt) is pinned above the log,
 * whole: the next part is judged against it, not against a paraphrase.
 */
export const clearInstructions = (progress: string, request?: string) => {
  const log = trimLog(progress);
  const notice = `Context cleared by breadcrumbs after a finished part of the work; the log above is the session history (${DIR}/${FILE}).`;
  const hasRequest = request !== undefined && request.trim() !== "";
  const what = hasRequest
    ? `the original request block below, then the progress log below (${log.length} characters), both reproduced verbatim and in full`
    : `the progress log below (${log.length} characters), reproduced verbatim and in full`;
  const pinned = hasRequest ? `<original-request>\n${request}\n</original-request>\n\n` : "";
  return `The work so far is logged, and the conversation is being cleared. Do not summarize the conversation. Your summary must be ${what}, followed by one line: "${notice}" Add nothing else.

${pinned}<progress-log>
${log}
</progress-log>`;
};

const paths = async ($: EngineInterface) => {
  const dir = `${await $.session.root()}/${DIR}`;
  return { dir, file: `${dir}/${FILE}`, ignore: `${dir}/.gitignore`, agents: `${dir}/${AGENTS}` };
};

/** A file's text, "" when it is missing. Blank files count as absent everywhere. */
const readText = async ($: EngineInterface, path: string) => ((await $.fs.exists(path)) ? await $.fs.read(path) : "");

const ensureIgnore = async ($: EngineInterface) => {
  const { ignore } = await paths($);
  if (!(await $.fs.exists(ignore))) await $.fs.write(ignore, "*\n");
};

/** Deletes files under `dir` (paths relative to it) with as few processes as the command line allows. */
const removeFiles = async ($: EngineInterface, dir: string, names: readonly string[]) => {
  const { platform } = await $.session.info();
  for (let i = 0; i < names.length; i += 40) {
    const chunk = names.slice(i, i + 40);
    const argv =
      platform === "windows"
        ? ["cmd", "/d", "/c", "del", "/q", ...chunk.map((n) => n.replace(/\//g, "\\"))]
        : ["rm", "-f", ...chunk];
    try {
      await $.process.run(argv, { cwd: dir, timeoutMs: 5000 });
    } catch {
      // the next session start tries again
    }
  }
};

/**
 * Moves a non-blank PROGRESS.md to `PROGRESS.<stamp>.md`. Falls back to copy and
 * empty when the move fails, rejects, or leaves the file in place.
 */
const archive = async ($: EngineInterface) => {
  const { dir, file } = await paths($);
  const text = await readText($, file);
  if (text.trim() === "") return;
  const base = `PROGRESS.${stamp()}`;
  let name = `${base}.md`;
  for (let i = 1; await $.fs.exists(`${dir}/${name}`); i++) name = `${base}-${i}.md`;
  const { platform } = await $.session.info();
  const argv = platform === "windows" ? ["cmd", "/d", "/c", "move", "/Y", FILE, name] : ["mv", FILE, name];
  try {
    const { exitCode } = await $.process.run(argv, { cwd: dir, timeoutMs: 1000 });
    if (exitCode === 0 && !(await $.fs.exists(file)) && (await $.fs.exists(`${dir}/${name}`))) return;
  } catch {
    // fall through to the copy
  }
  await $.fs.write(`${dir}/${name}`, text);
  await $.fs.write(file, "");
};

/**
 * Appends `text` to PROGRESS.md as `sessionId`'s log. A log another session
 * left (or one from before the session marker) is archived first, so sessions
 * never share one.
 */
const appendToLog = async ($: EngineInterface, sessionId: string, text: string) => {
  const { file } = await paths($);
  await ensureIgnore($);
  let prev = await readText($, file);
  if (prev.trim() !== "" && logSession(prev) !== sessionId) {
    await archive($);
    prev = "";
  }
  if (prev.trim() === "") prev = `# Progress\n${header(sessionId)}\n`;
  await $.fs.write(file, prev.trimEnd() + "\n" + text);
};

/** Parses the fork's reply into its status and the entry body. The first status line counts. */
export const parseReply = (text: string): { isDone: boolean; title: string; body: string } => {
  const lines = text.trim().split(/\r?\n/);
  let isDone = false;
  let hasStatus = false;
  let title = "Progress";
  const body: string[] = [];
  for (const line of lines) {
    if (/^\s*\**STATUS\**:/i.test(line)) {
      // only a line naming one status counts: an echoed "DONE or CONTINUE" reads as CONTINUE
      const status = line.match(/^\s*\**STATUS\**:\s*\**\s*(DONE|CONTINUE)\s*\**\s*\.?\s*$/i);
      if (!hasStatus && status) isDone = (status[1] ?? "").toUpperCase() === "DONE";
      hasStatus = true;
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

/** A subagent's log file: `<session>--<agent>.md`, so a session merges only its own. */
const agentFile = (sessionId: string, agentId: string) => `${safe(sessionId)}--${safe(agentId)}.md`;

/** Per session, the newest transcript row logged for each agent: what a resumed agent reads on from. */
type Anchors = { at: number; rows: Record<string, string> };
const anchorKey = (sessionId: string) => `seen:${sessionId}`;
const readAnchors = async ($: EngineInterface, sessionId: string): Promise<Anchors> => {
  const v = (await $.store.get(anchorKey(sessionId))) as Anchors | undefined;
  return v && typeof v === "object" && v.rows ? v : { at: Date.now(), rows: {} };
};

/** State one registration shares across its hooks. */
type State = {
  /** Bumped at every session end: work queued before it is for a conversation that is gone. */
  generation: number;
  /** Bumped at every main-thread turn start: a DONE from before a newer turn must not clear it. */
  mainTurns: number;
  /** Every log write runs through here, one at a time. */
  queue: Promise<void>;
  /** False for `-p` runs and the SDK: nothing is logged there. */
  isInteractive: boolean;
  /** The running or last main-thread turn's id (`turn.start`'s `turnId`). */
  turnId?: string;
  /** Whether a main-thread turn is running now. */
  isRunning: boolean;
  /** The last Checkpoint call of a main turn, waiting for that turn to end. */
  pending?: Pending;
  /** Continuations submitted since the person's last own prompt. */
  continuations: number;
  /**
   * The person's own prompts since the last finished request, oldest first: the
   * one that started the loop and every later one (a correction, a "go on").
   * Pinned in every checkpoint clear; emptied once the request is done.
   */
  requests: string[];
  /** Main-thread tool calls since the last Checkpoint call, for the reminder. */
  callsSinceCheckpoint: number;
  /** The last main step said something is done; its next tool result carries DONE_REMINDER. */
  saidDone: boolean;
  /** A main turn the person typed into: a checkpoint from it neither clears nor continues. */
  spokenTurn?: string;
};

/** The person's prompts as one pinned block: the first verbatim, later ones marked. */
const pinnedRequest = (requests: readonly string[]) =>
  requests.map((r, i) => (i === 0 ? r : `Later prompt from the person:\n${r}`)).join("\n\n");

type Pending = {
  /** The turn that called the tool. */
  turnId?: string;
  status: "part" | "done";
  title: string;
  next?: string;
  gen: number;
  sessionId: string;
  /** A person's own prompt arrived: no clear, no continuation. */
  isCancelled: boolean;
  /** Its turn ended with an answer: the clear may run once no turn runs. */
  isReady: boolean;
};

const enqueue = (st: State, job: () => Promise<void>) => {
  const run = st.queue.then(job, job);
  st.queue = run.catch(() => {});
  return run;
};

/** Appends a finished subagent turn to that agent's own log. */
const recordAgent = async ($: EngineInterface, st: State, gen: number, agent: AgentInfo, answer: string) => {
  if (gen !== st.generation) return;
  try {
    const sessionId = await $.session.id();
    // A resumed agent (SendMessage to it, or a respawn by id) keeps its id and
    // transcript: read only the rows after the last turn logged, so earlier
    // runs' files and commands are not listed again.
    const anchors = await readAnchors($, sessionId);
    const seen = anchors.rows[agent.id];
    let found = await $.session.messages(
      seen === undefined ? { agentId: agent.id, last: 4096 } : { agentId: agent.id, after: seen },
    );
    // the anchor row is gone (the agent compacted): fall back to the newest rows
    if ("deny" in found && seen !== undefined) found = await $.session.messages({ agentId: agent.id, last: 50 });
    const messages = "deny" in found ? [] : found;
    if (gen !== st.generation) return;
    const { agents } = await paths($);
    await ensureIgnore($);
    const file = `${agents}/${agentFile(sessionId, agent.id)}`;
    await $.fs.write(file, (await readText($, file)) + agentEntry(agent, messages, answer, seen !== undefined));
    // set only once the entry is written, so a failed write is retried next turn
    const newest = messages.at(-1)?.uuid;
    if (newest !== undefined) {
      await $.store.set(anchorKey(sessionId), { at: Date.now(), rows: { ...anchors.rows, [agent.id]: newest } });
    }
  } catch (err) {
    $.ui.toast(`breadcrumbs: subagent not logged (${err instanceof Error ? err.message : String(err)})`);
  }
};

/** Agents whose loop may still take another turn: their log stays apart. */
const LIVE = new Set<AgentInfo["status"]>(["pending", "running", "waiting", "idle"]);

/**
 * Moves this session's logs of subagents that are done into PROGRESS.md, then
 * empties them (no shell: emptied logs count as absent and are deleted at the
 * next session start). With `isAll`, every log goes: the session is ending.
 */
export const mergeAgents = async ($: EngineInterface, sessionId: string, isAll = false) => {
  const { agents } = await paths($);
  if (!(await $.fs.exists(agents))) return;
  const prefix = `${safe(sessionId)}--`;
  const live = isAll
    ? new Set<string>()
    : new Set((await $.agent.list()).filter((a) => LIVE.has(a.status)).map((a) => agentFile(sessionId, a.id)));
  const logs = (await $.fs.list(agents)).filter(
    (f) => f.kind === "file" && f.name.startsWith(prefix) && f.name.endsWith(".md") && !live.has(f.name),
  );
  // oldest first, so the merged entries keep the order they happened in
  logs.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let merged = "";
  const done: string[] = [];
  for (const log of logs) {
    const text = (await $.fs.read(`${agents}/${log.name}`)).trim();
    if (text === "") continue;
    merged += `\n${text}\n`;
    done.push(log.name);
  }
  if (merged === "") return;
  await appendToLog($, sessionId, merged);
  for (const name of done) await $.fs.write(`${agents}/${name}`, "");
};

const record = async ($: EngineInterface, st: State, gen: number, turn: number, isLogOnly = false) => {
  if (gen !== st.generation) return;
  $.ui.status("breadcrumbs: writing progress");
  try {
    const sessionId = await $.session.id();
    // still the conversation this turn ran in: no /clear or session switch since
    const isCurrent = async () => gen === st.generation && (await $.session.id()) === sessionId;
    // finished subagents first, so the main entry and any clear include them
    await mergeAgents($, sessionId);
    const reply = await $.model.fork({ prompt: FORK_PROMPT });
    if (!reply.isAnswered) {
      if (reply.reason !== "nothing-to-fork") $.ui.toast(`breadcrumbs: no summary (${reply.reason})`);
      return;
    }
    if (!(await isCurrent())) return;
    const { isDone, title, body } = parseReply(reply.text);
    const entry = `\n## ${human()} · ${isDone ? "DONE" : "in progress"} · ${title}\n\n${body || "- (no details)"}\n`;
    await appendToLog($, sessionId, entry);
    if (!isDone) return;
    // a checkpoint waited on this turn's end: it clears and continues, this entry is only logged
    if (isLogOnly) return;
    if (turn !== st.mainTurns) {
      $.ui.toast("breadcrumbs: logged, context kept (a newer turn started)");
      return;
    }
    // the person may have turned it off while the fork ran
    if (!(await resolveEnabled($)).isEnabled || !(await isCurrent())) return;
    try {
      const { file } = await paths($);
      const compacted = await $.session.compact({ instructions: clearInstructions(await readText($, file)) });
      // the request is finished: the next prompt starts a new one
      st.requests = [];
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

/**
 * After a checkpoint turn ended with an answer and no turn runs: clears the
 * context to the log, then for a part submits the continuation. A turn that
 * started meanwhile (a background notification) makes the compaction reject;
 * the pending checkpoint then waits for that turn's end.
 */
const flushCheckpoint = async ($: EngineInterface, st: State) => {
  const p = st.pending;
  if (p?.isCancelled) {
    st.pending = undefined;
    return;
  }
  if (p === undefined || !p.isReady || st.isRunning) return;
  const isCurrent = async () => p.gen === st.generation && (await $.session.id()) === p.sessionId;
  if (!(await isCurrent()) || !(await resolveEnabled($)).isEnabled) {
    st.pending = undefined;
    return;
  }
  let skip: string | undefined;
  try {
    const { file } = await paths($);
    skip = (
      await $.session.compact({ instructions: clearInstructions(await readText($, file), pinnedRequest(st.requests)) })
    ).skip;
  } catch {
    // a turn is running: the next turn end tries again
    return;
  }
  if (st.pending === p) st.pending = undefined;
  if (skip !== undefined) {
    $.ui.toast(`breadcrumbs: logged, context kept (${skip})`);
    return;
  }
  if (p.status === "done") {
    st.requests = [];
    $.ui.toast(`breadcrumbs: "${p.title}" done, context cleared to PROGRESS.md`);
    return;
  }
  // the person typed while the context was being cleared, or the session moved on
  if (p.isCancelled || !(await isCurrent())) return;
  if (st.continuations >= MAX_CONTINUATIONS) {
    $.ui.toast(`breadcrumbs: ${MAX_CONTINUATIONS} parts in a row, stopped; send a prompt to go on`);
    return;
  }
  st.continuations++;
  // not awaited: the queue must not wait on the turn this starts
  $.prompt.submit({ text: continuationPrompt(p.next ?? "") }).catch((err: unknown) => {
    $.ui.toast(`breadcrumbs: could not continue (${err instanceof Error ? err.message : String(err)})`);
  });
};

/**
 * Housekeeping at session start: emptied agent logs, other sessions' stale
 * ones, archives beyond the newest KEEP_ARCHIVES, and stale resume anchors.
 */
export const prune = async ($: EngineInterface) => {
  try {
    const sessionId = await $.session.id();
    const { dir, agents } = await paths($);
    const now = Date.now();
    const doomed: string[] = [];
    if (await $.fs.exists(agents)) {
      for (const f of await $.fs.list(agents)) {
        if (f.kind !== "file" || !f.name.endsWith(".md")) continue;
        const isOwn = f.name.startsWith(`${safe(sessionId)}--`);
        if (f.size === 0 || (!isOwn && now - f.mtimeMs > STALE_MS)) doomed.push(`${AGENTS}/${f.name}`);
      }
    }
    if (await $.fs.exists(dir)) {
      const archives = (await $.fs.list(dir))
        .filter((f) => f.kind === "file" && /^PROGRESS\.\d{8}-\d{6}(-\d+)?\.md$/.test(f.name))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      doomed.push(...archives.slice(KEEP_ARCHIVES).map((f) => f.name));
    }
    if (doomed.length > 0) await removeFiles($, dir, doomed);
    for (const key of await $.store.keys()) {
      if (!key.startsWith("seen:") || key === anchorKey(sessionId)) continue;
      const v = (await $.store.get(key)) as Anchors | undefined;
      if (!v || typeof v.at !== "number" || now - v.at > STALE_MS) await $.store.delete(key);
    }
  } catch {
    // housekeeping only
  }
};

/** Where an on/off setting came from, most specific first. */
type Source = "project" | "global" | "default";

const GLOBAL_KEY = "enabled:global";
/** One key per project however the root is spelled: slashes, a trailing one, a Windows drive's case. */
export const normRoot = (root: string) => {
  const r = root.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
  return /^[A-Za-z]:/.test(r) ? r.toLowerCase() : r;
};
const projectKey = (root: string) => `enabled:project:${normRoot(root)}`;
/** The key versions before normRoot wrote, still read so an old setting holds. */
const legacyKey = (root: string) => `enabled:project:${root}`;

/** Whether breadcrumbs runs here: the project's setting, else the global one, else on. */
export const resolveEnabled = async ($: EngineInterface): Promise<{ isEnabled: boolean; source: Source }> => {
  const root = await $.session.root();
  let project = await $.store.get(projectKey(root));
  if (typeof project !== "boolean") project = await $.store.get(legacyKey(root));
  if (typeof project === "boolean") return { isEnabled: project, source: "project" };
  const global = await $.store.get(GLOBAL_KEY);
  if (typeof global === "boolean") return { isEnabled: global, source: "global" };
  return { isEnabled: true, source: "default" };
};

/** Why the Checkpoint tool is not offered now, undefined when it is. */
const notOffered = async ($: EngineInterface, st: State) => {
  if (!st.isInteractive) return "Checkpoint is for interactive sessions only.";
  if (!(await resolveEnabled($)).isEnabled) return "breadcrumbs is off here; carry on without checkpoints.";
  return undefined;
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

  if (action === "on" || action === "off" || action === "reset") {
    // the old spelling of the key would otherwise outlive this change
    if (!isGlobal && legacyKey(root) !== key) await $.store.delete(legacyKey(root));
    if (action === "reset") await $.store.delete(key);
    else await $.store.set(key, action === "on");
    // the Checkpoint tool follows the setting from the next turn on
    $.ui.invalidate("tool.list");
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
  const st: State = {
    generation: 0,
    mainTurns: 0,
    queue: Promise.resolve(),
    isInteractive: true,
    isRunning: false,
    continuations: 0,
    requests: [],
    callsSinceCheckpoint: 0,
    saidDone: false,
  };

  on("session.start", async ($, e, next) => {
    // tool.list may have been answered before a -p run said so
    if (st.isInteractive !== e.isInteractive) $.ui.invalidate("tool.list");
    st.isInteractive = e.isInteractive;
    await $.command.register({
      name: "breadcrumbs",
      description: "Turn breadcrumbs on or off for this project, or with --global for all projects",
      argumentHint: "[on|off|reset|status] [--global]",
      immediate: true,
    });
    // detached: housekeeping must not hold up the start
    void enqueue(st, () => prune($));
    return next(e);
  });

  on("command.run", { command: "breadcrumbs" }, async ($, e) => ({ text: await runCommand($, e.args) }));

  on("tool.list", async ($, e, next) => {
    const listed = await next(e);
    if (listed.value === undefined) return listed;
    return { value: withCheckpoint(listed.value, (await notOffered($, st)) === undefined) };
  });

  // an added tool's name is in no type the engine ships: the matcher takes it as given
  on("tool.call", { tool: CHECKPOINT as never }, async ($, call) => {
    const e = call as unknown as CheckpointInput & { agentId?: string };
    // the pool is shared with subagents, so the tool cannot be hidden from them
    if (e.agentId !== undefined) return { deny: "Checkpoint is for the main conversation only." };
    const why = (await notOffered($, st)) ?? checkInput(e);
    if (why !== undefined) return { deny: why };
    const input = e;
    st.callsSinceCheckpoint = 0;
    st.saidDone = false;
    const gen = st.generation;
    const sessionId = await $.session.id();
    // the last call of a turn decides what follows it
    st.pending = {
      turnId: st.turnId,
      status: input.status,
      title: input.title.trim(),
      next: input.next?.trim(),
      gen,
      sessionId,
      // the person spoke in this turn: their message stands, the loop stops
      isCancelled: st.turnId !== undefined && st.spokenTurn === st.turnId,
      isReady: false,
    };
    void enqueue(st, async () => {
      if (gen !== st.generation || (await $.session.id()) !== sessionId) return;
      try {
        await mergeAgents($, sessionId);
        await appendToLog($, sessionId, checkpointEntry(input));
      } catch (err) {
        $.ui.toast(`breadcrumbs: checkpoint not logged (${err instanceof Error ? err.message : String(err)})`);
      }
    });
    return { result: CHECKPOINT_RESULT } as never;
  });

  on("tool.call", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined || (e.tool as string) === CHECKPOINT) return result;
    const reminder = st.saidDone
      ? DONE_REMINDER
      : ++st.callsSinceCheckpoint % REMIND_EVERY === 0
        ? REMINDER
        : undefined;
    if (reminder === undefined || "deny" in result) return result;
    st.saidDone = false;
    st.callsSinceCheckpoint = 0;
    if ((await notOffered($, st)) !== undefined) return result;
    return { ...result, context: [...(result.context ?? []), reminder] };
  });

  // Reads the response as it streams past, unchanged; returning nothing keeps the engine's result.
  on("turn.step", async function* (_, e, next) {
    let text = "";
    const tools: string[] = [];
    for await (const chunk of next(e)) {
      if (chunk.kind === "text") text += chunk.text;
      else if (chunk.kind === "tool") tools.push(chunk.name);
      yield chunk;
    }
    if (e.agentId === undefined && saysDone(text, tools)) st.saidDone = true;
  });

  on("prompt.submit", async (_, e, next) => {
    // The plugin's own continuations arrive here too (origin `plugin`) and are ignored.
    // Only the person's own prompts (terminal or Remote Control) stop the loop; notifications only delay it.
    const kind = e.origin.kind;
    if (e.command === undefined && (kind === "composer" || kind === "bridge")) {
      st.requests = [...st.requests, e.text];
      st.continuations = 0;
      // typed into a running turn: a checkpoint from that turn must not clear their message away
      if (e.turnId !== undefined) st.spokenTurn = e.turnId;
      // kept, not dropped, so its own turn still skips the fork; turn end or the flush drops it
      if (st.pending !== undefined) st.pending.isCancelled = true;
    }
    return next(e);
  });

  on("turn.start", async (_, e, next) => {
    if (e.agentId === undefined) {
      st.mainTurns++;
      st.turnId = e.turnId;
      st.isRunning = true;
    }
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    const gen = st.generation;
    if (e.agentId === undefined) {
      st.isRunning = false;
      const p = st.pending;
      // this turn called Checkpoint: its entry is written, so no fork
      const isOwn = p !== undefined && !p.isReady && p.turnId === e.turnId;
      if (isOwn) {
        if (e.reason === "answer" && !p.isCancelled) p.isReady = true;
        else st.pending = undefined;
      } else if (e.reason === "aborted" && p?.isReady) {
        // Esc on any turn while a checkpoint waits: the person wants it to stop
        st.pending = undefined;
      } else if (st.isInteractive && e.reason === "answer" && (await resolveEnabled($)).isEnabled) {
        const turn = st.mainTurns;
        const isLogOnly = p?.isReady === true && !p.isCancelled;
        // Detached so the turn ends first; the fork and the compaction run after it.
        void enqueue(st, () => record($, st, gen, turn, isLogOnly));
      }
      // a checkpoint waiting on this turn's end, its own or a background one's
      if (st.pending?.isReady) void enqueue(st, () => flushCheckpoint($, st));
      return result;
    }
    if (!st.isInteractive || e.reason !== "answer" || !(await resolveEnabled($)).isEnabled) return result;
    // read now: the engine drops a finished agent from the list soon after.
    // Workflow agents and the engine's own forks carry ids no list names: skip them.
    const agentId = e.agentId;
    const agent = (await $.agent.list()).find((a) => a.id === agentId);
    if (agent !== undefined) void enqueue(st, () => recordAgent($, st, gen, agent, e.answer));
    return result;
  });

  on("session.end", async ($, e, next) => {
    // anything still queued belongs to the conversation that is ending
    st.generation++;
    st.pending = undefined;
    st.requests = [];
    st.continuations = 0;
    st.callsSinceCheckpoint = 0;
    st.saidDone = false;
    try {
      // fs writes only, then at most one process: this fits the hook's short budget
      await mergeAgents($, e.sessionId, true);
      if (e.reason === "clear" || e.reason === "prompt_input_exit") await archive($);
      await $.store.delete(anchorKey(e.sessionId));
    } catch {
      // the end of the session goes on regardless
    }
    return next(e);
  });
};
