import type { Register, EngineInterface } from "claude-code";

/** Automatic continuations in a row; only a person's own prompt starts the count again. */
export const MAX_CONTINUATIONS = 25;

/** The skills that run a plan task by task (`Skill` tool, `skill` argument). */
export const PLAN_SKILLS: ReadonlySet<string> = new Set([
  "superpowers:executing-plans",
  "superpowers:subagent-driven-development",
]);

/** Keys the engine adds to a tool's input that are not the tool's own arguments. */
const RESERVED_KEYS = new Set(["tool", "tool_use_id", "agentId", "requestMeta", "consent"]);

/** A tool call as raw text to scan: its own string arguments, one per line, a newline, then its output. */
export const callText = (input: Record<string, unknown>, result: { result?: unknown; text?: string }): string => {
  const args = Object.entries(input)
    .filter(([k, v]) => !RESERVED_KEYS.has(k) && typeof v === "string")
    .map(([, v]) => v);
  const out = result.text ?? (typeof result.result === "string" ? result.result : JSON.stringify(result.result));
  return `${args.join("\n")}\n${out}`;
};

/** Every N in `Task N: complete`, once each, in order. */
export const completedIn = (text: string): number[] => {
  const found: number[] = [];
  for (const m of text.matchAll(/\bTask (\d+): complete\b/g)) {
    const n = Number(m[1]);
    if (!found.includes(n)) found.push(n);
  }
  return found;
};

/** The first `.superpowers/sdd/<dir>/progress.md` path in the text, with `/` for any slash and quotes dropped. A path with spaces needs quotes. */
export const ledgerPathIn = (text: string): string | undefined => {
  const t = text.replace(/\\+/g, "/");
  const start = /(?:\/|[\w.~][^\s"'<>=/]*\/)/.source;
  const quoted = new RegExp(String.raw`["']((?:${start}[^"']*?)?\.superpowers/sdd/[^/"']+/progress\.md)["']`).exec(t);
  if (quoted) return quoted[1] ?? undefined;
  const bare = String.raw`(?:^|[\s"'=>])((?:${start}[^\s"'<>=]*?)?\.superpowers/sdd/[^/\s"']+/progress\.md)(?![\w.-])`;
  return new RegExp(bare).exec(t)?.[1];
};

/** The first `.superpowers/sdd/<dir>` workspace named in the text, as in `ledgerPathIn`, without what follows `<dir>`. */
export const workspaceIn = (text: string): string | undefined => {
  const t = text.replace(/\\+/g, "/");
  const start = /(?:\/|[\w.~][^\s"'<>=/]*\/)/.source;
  const dir = String.raw`\.superpowers/sdd/[^/\s"'<>.][^/"'<>]*?`;
  const quoted = new RegExp(String.raw`["']((?:${start}[^"']*?)?${dir})(?:/[^"']*)?["']`).exec(t);
  if (quoted) return quoted[1];
  const bare = new RegExp(String.raw`(?:^|[\s"'=>])((?:${start}[^\s"'<>=]*?)?${dir})(?=[/\s"'<>]|$)`).exec(t);
  return bare?.[1]?.replace(/[.,;:)\]]+$/, "");
};

/** The plan path in a ledger's first line, `# SDD ledger \u2014 plan: <path>`. */
export const ledgerPlan = (ledger: string): string | undefined =>
  ledger.match(/^# SDD ledger \u2014 plan: (.+?)\s*$/m)?.[1];

/** Whether the ledger has a line `Task <n>: complete`. */
export const ledgerHas = (ledger: string, n: number): boolean => new RegExp(`^Task ${n}: complete`, "m").test(ledger);

/** The highest N among a plan's `### Task N:` headings. */
export const lastTask = (plan: string): number | undefined => {
  const ns = [...plan.matchAll(/^### Task (\d+):/gm)].map((m) => Number(m[1]));
  return ns.length ? Math.max(...ns) : undefined;
};

/** Context tokens from which a ledgered task arms a clear. */
export const THRESHOLD = 100_000;

/** The note on the result that carried the ledger line, and the text every further call of that turn is denied with. */
export const endTurnNote = (n: number, tokens: number): string =>
  `breadcrumbs: Task ${n} is in the ledger and the context holds ${tokens} tokens. End your turn now. Breadcrumbs will clear the context and continue the plan from the ledger.`;

type RunFacts = { skill: string; plan?: string; ledger: string };

const nextStep = (isFinal: boolean) =>
  isFinal ? "run the skill's final review of the whole branch." : "continue with the next task.";

/** What the compaction summary must say, as exactly these lines. */
export const clearInstructions = (run: RunFacts, task: number, isFinal: boolean): string =>
  [
    "Write the summary as exactly these lines and nothing else:",
    `Plan run under ${run.skill}.`,
    `Plan: ${run.plan ?? "see the ledger's first line"}`,
    `Ledger: ${run.ledger}`,
    `Last completed task: Task ${task}.`,
    `Read the ledger and \`git log\`, then ${nextStep(isFinal)}`,
  ].join("\n");

/** The prompt that resumes the plan run after the clear. */
export const continuationPrompt = (run: RunFacts, task: number, isFinal: boolean): string =>
  [
    `breadcrumbs cleared the context after Task ${task}. You are still running the plan under ${run.skill}; do not invoke the skill again.`,
    `Plan: ${run.plan ?? "see the ledger's first line"}`,
    `Ledger: ${run.ledger}`,
    `Read the ledger and \`git log\`, then ${nextStep(isFinal)}`,
  ].join("\n");

/** Subagent statuses that still owe a result; an idle teammate would hold the clear forever. */
const LIVE: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);

/** State one registration shares across its hooks. */
type State = {
  /** Bumped at every session end: work queued before it is for a conversation that is gone. */
  generation: number;
  /** Every write runs through here, one at a time. */
  queue: Promise<void>;
  /** False for `-p` runs and the SDK. */
  isInteractive: boolean;
  /** The running or last main-thread turn's id (`turn.start`'s `turnId`). */
  turnId?: string;
  /** Whether a main-thread turn is running now. */
  isRunning: boolean;
  /** Main-thread tool calls in the running or last main-thread turn. */
  turnCalls: number;
  /** Continuations submitted since the person's last own prompt. */
  continuations: number;
  /** The plan run: its skill, and what was seen of its ledger. A new skill call replaces it. */
  run?: { skill: string; workspace?: string; ledger?: string; plan?: string; lastTask?: number; done: Set<number> };
  /** A clear armed by a ledgered task: the turn must end, then the context is cleared. */
  armed?: {
    turnId?: string;
    task: number;
    /** The context size when it was armed, for the deny text. */
    tokens: number;
    isFinal: boolean;
    gen: number;
    sessionId: string;
    isReady: boolean;
    isCancelled: boolean;
  };
};

const enqueue = (st: State, job: () => Promise<void>) => {
  const run = st.queue.then(job, job);
  st.queue = run.catch(() => {});
  return run;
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

const USAGE = "Usage: /breadcrumbs [on|off|reset|status] [--global]";

/** Runs `/breadcrumbs <args>` and returns the line it prints. */
export const runCommand = async ($: EngineInterface, args: string, run?: State["run"]): Promise<string> => {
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
  } else if (action !== "status") {
    return USAGE;
  }

  const { isEnabled, source } = await resolveEnabled($);
  const now = `breadcrumbs is ${isEnabled ? "on" : "off"} here (${source === "default" ? "default" : `${source} setting`})`;
  if (action === "status") {
    const last = run?.done.size ? String(Math.max(...run.done)) : "none";
    const part = run ? `Plan run: ${run.skill}, plan ${run.plan ?? "unknown"}, last task ${last}.` : "No plan run.";
    return `${now}. ${part} Clears plan runs at ${THRESHOLD} tokens.`;
  }
  const did = action === "reset" ? `Cleared the setting ${scope}` : `Turned ${action} ${scope}`;
  // a project setting outranks the global one: say so when it hides this change
  const shadowed = isGlobal && source === "project" ? "; this project's own setting still applies" : "";
  return `${did}. ${now}${shadowed}.`;
};

/** The text of a file, or undefined when it cannot be read. */
const tryRead = async ($: EngineInterface, path: string): Promise<string | undefined> => {
  try {
    return (await $.fs.exists(path)) ? await $.fs.read(path) : undefined;
  } catch {
    return undefined;
  }
};

/** Whether the engine runs on Windows; unknown is not. */
const isWindows = async ($: EngineInterface): Promise<boolean> => {
  try {
    return (await $.session.info()).platform === "windows";
  } catch {
    return false;
  }
};

/** A path as given, or against the project root when it is relative; on Windows `/c/...` (Git Bash) becomes `C:/...`. */
const absolute = async ($: EngineInterface, path: string): Promise<string> => {
  const msys = /^[\\/]([A-Za-z])(?=[\\/]|$)/.exec(path);
  if (msys?.[1] && (await isWindows($))) return `${msys[1].toUpperCase()}:${path.slice(2) || "/"}`;
  if (/^(?:[\\/]|[A-Za-z]:[\\/])/.test(path)) return path;
  const root = (await $.session.root()).replace(/[\\/]+$/, "");
  return `${root}/${path.replace(/^\.\//, "")}`;
};

/** The tools whose path argument is a whole path, spaces and all. */
const FILE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** A ledger file, matched on a whole path. */
const LEDGER_FILE = /(?:^|\/)\.superpowers\/sdd\/[^/]+\/progress\.md$/;

/** The path a file tool writes, with `/` for any slash; undefined for other tools. */
export const filePathOf = (input: Record<string, unknown>): string | undefined => {
  if (typeof input.tool !== "string" || !FILE_TOOLS.has(input.tool)) return undefined;
  const path = input.file_path ?? input.notebook_path;
  return typeof path === "string" ? path.replace(/\\+/g, "/") : undefined;
};

/** Whether two paths name one file however they are spelled. */
const samePath = (a: string, b: string) => normRoot(a) === normRoot(b);

/** Records the plan workspace a call names, absolute; once the run has its ledger, the workspace is fixed. */
export const noteWorkspace = async (
  $: EngineInterface,
  st: State,
  text: string,
  input: Record<string, unknown> = {},
): Promise<void> => {
  const run = st.run;
  const path = filePathOf(input);
  const named = run && run.ledger === undefined ? workspaceIn(path === undefined ? text : `"${path}"`) : undefined;
  if (!run || !named) return;
  run.workspace = await absolute($, named);
};

/** The ledger a call wrote: the path it names, else the one in the plan workspace seen, else none. */
export const findLedger = async (
  $: EngineInterface,
  st: State,
  text: string,
  input: Record<string, unknown> = {},
): Promise<string | undefined> => {
  const path = filePathOf(input);
  const named = path !== undefined && LEDGER_FILE.test(path) ? path : ledgerPathIn(text);
  if (named) return absolute($, named);
  const ws = st.run?.workspace;
  return ws === undefined ? undefined : `${ws}/progress.md`;
};

/** Reads a call's text for completed tasks the ledger confirms; arms the clear when the context is large and returns the note. */
export const onLedgerCall = async (
  $: EngineInterface,
  st: State,
  text: string,
  input: Record<string, unknown> = {},
): Promise<string | undefined> => {
  const run = st.run;
  if (!run) return undefined;
  await noteWorkspace($, st, text, input);
  const found = completedIn(text).filter((n) => !run.done.has(n));
  if (!found.length) return undefined;
  const ledgerPath = await findLedger($, st, text, input);
  if (!ledgerPath) return undefined;
  // another plan's ledger: the run keeps its own
  if (run.ledger !== undefined && !samePath(ledgerPath, run.ledger)) return undefined;
  const ledger = await tryRead($, ledgerPath);
  if (ledger === undefined) return undefined;
  const named = ledgerPlan(ledger);
  const plan = named === undefined ? run.plan : await absolute($, named);
  if (run.ledger !== undefined && plan !== undefined && run.plan !== undefined && !samePath(plan, run.plan)) {
    return undefined;
  }
  const confirmed = found.filter((n) => ledgerHas(ledger, n));
  if (!confirmed.length) return undefined;
  const planText = plan === undefined ? undefined : await tryRead($, plan);
  const tokens = (await $.session.usage()).context.tokens ?? 0;
  for (const n of confirmed) run.done.add(n);
  run.ledger = ledgerPath;
  run.workspace = ledgerPath.replace(/[\\/]progress\.md$/, "");
  run.plan = plan;
  if (planText !== undefined) run.lastTask = lastTask(planText);
  const n = Math.max(...confirmed);
  if (tokens < THRESHOLD) return undefined;
  st.armed = {
    turnId: st.turnId,
    task: n,
    tokens,
    isFinal: run.lastTask !== undefined && n >= run.lastTask,
    gen: st.generation,
    sessionId: await $.session.id(),
    isReady: false,
    isCancelled: false,
  };
  return endTurnNote(n, tokens);
};

/**
 * After the armed turn ended with an answer: compacts to the few lines, then
 * continues. A turn that started meanwhile makes the compaction reject; the
 * clear then waits for that turn's end. Live subagents hold it too.
 */
const flushClear = async ($: EngineInterface, st: State) => {
  const a = st.armed;
  if (a === undefined) return;
  if (a.isCancelled) {
    st.armed = undefined;
    return;
  }
  if (!a.isReady || st.isRunning) return;
  const isCurrent = async () => a.gen === st.generation && (await $.session.id()) === a.sessionId;
  const run = st.run;
  if (!run?.ledger || !(await isCurrent()) || !(await resolveEnabled($)).isEnabled) {
    if (st.armed === a) st.armed = undefined;
    return;
  }
  try {
    // a child's result is still due: the next turn end tries again
    if ((await $.agent.list()).some((x) => LIVE.has(x.status))) return;
  } catch {
    return;
  }
  const facts = { skill: run.skill, plan: run.plan, ledger: run.ledger };
  let skip: string | undefined;
  try {
    skip = (await $.session.compact({ instructions: clearInstructions(facts, a.task, a.isFinal) })).skip;
  } catch {
    // a turn is running: the next turn end tries again
    return;
  }
  if (st.armed === a) st.armed = undefined;
  if (skip !== undefined) {
    $.ui.toast(`breadcrumbs: context kept (${skip})`);
    return;
  }
  // the person typed while the context was being cleared, or the session moved on
  if (a.isCancelled || !(await isCurrent())) return;
  if (st.continuations >= MAX_CONTINUATIONS) {
    $.ui.toast(`breadcrumbs: ${MAX_CONTINUATIONS} continuations in a row, stopped; send a prompt to go on`);
    return;
  }
  st.continuations++;
  // not awaited: the queue must not wait on the turn this starts
  $.prompt.submit({ text: continuationPrompt(facts, a.task, a.isFinal) }).catch((err: unknown) => {
    $.ui.toast(`breadcrumbs: could not continue (${err instanceof Error ? err.message : String(err)})`);
  });
};

export const register: Register = (on) => {
  const st: State = {
    generation: 0,
    queue: Promise.resolve(),
    isInteractive: true,
    isRunning: false,
    turnCalls: 0,
    continuations: 0,
  };

  on("session.start", async ($, e, next) => {
    st.isInteractive = e.isInteractive;
    await $.command.register({
      name: "breadcrumbs",
      description: "Turn breadcrumbs on or off for this project, or with --global for all projects",
      argumentHint: "[on|off|reset|status] [--global]",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "breadcrumbs" }, async ($, e) => ({ text: await runCommand($, e.args, st.run) }));

  on("prompt.submit", async (_, e, next) => {
    // Only the person's own prompts (terminal or Remote Control) start the continuation count again.
    const kind = e.origin.kind;
    if (e.command !== undefined && PLAN_SKILLS.has(e.command.name)) {
      st.run = { skill: e.command.name, done: new Set() };
    }
    if (e.command === undefined && (kind === "composer" || kind === "bridge")) {
      st.continuations = 0;
      if (st.armed) st.armed.isCancelled = true;
    }
    return next(e);
  });

  on("tool.call", async ($, e, next) => {
    if (e.agentId !== undefined) return next(e);
    st.turnCalls++;
    const a = st.armed;
    if (a && !a.isReady && !a.isCancelled && a.turnId === st.turnId) {
      return { deny: endTurnNote(a.task, a.tokens) };
    }
    if (e.tool === "Skill" && PLAN_SKILLS.has(e.skill)) st.run = { skill: e.skill, done: new Set() };
    const result = await next(e);
    if (!st.run || result.deny !== undefined || !st.isInteractive) return result;
    try {
      if (!(await resolveEnabled($)).isEnabled) return result;
      const note = await onLedgerCall($, st, callText(e, result), e);
      return note ? { ...result, context: [...(result.context ?? []), note] } : result;
    } catch {
      return result;
    }
  });

  on("turn.start", async (_, e, next) => {
    if (e.agentId === undefined) {
      st.turnId = e.turnId;
      st.isRunning = true;
      st.turnCalls = 0;
    }
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined) return result;
    st.isRunning = false;
    const a = st.armed;
    if (a && !a.isReady && a.turnId === e.turnId) {
      if (e.reason === "answer" && !a.isCancelled) a.isReady = true;
      else st.armed = undefined;
    } else if (a?.isReady && (e.reason === "aborted" || st.turnCalls > 0)) {
      // Esc, or a later turn did work: a clear now could land in the middle of a task
      st.armed = undefined;
    }
    // the skill deletes its workspace after the final review: the plan run is over
    if (st.run?.ledger) {
      let isGone = false;
      try {
        isGone = !(await $.fs.exists(st.run.ledger));
      } catch {
        // unreadable is not gone
      }
      if (isGone) {
        st.run = undefined;
        st.armed = undefined;
      }
    }
    // a throw leaves the clear armed for the next turn end, not an unhandled rejection
    if (st.armed?.isReady) enqueue(st, () => flushClear($, st)).catch(() => {});
    return result;
  });

  on("session.end", async (_, e, next) => {
    // anything still queued belongs to the conversation that is ending
    st.generation++;
    st.continuations = 0;
    st.run = undefined;
    st.armed = undefined;
    return next(e);
  });
};
