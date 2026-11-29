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

/** A tool call as text to scan: its own arguments as JSON, a newline, then its output. */
export const callText = (input: Record<string, unknown>, result: { result?: unknown; text?: string }): string => {
  const args = Object.fromEntries(Object.entries(input).filter(([k]) => !RESERVED_KEYS.has(k)));
  return `${JSON.stringify(args)}\n${result.text ?? JSON.stringify(result.result)}`;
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

/** Undoes JSON string escaping of backslashes and quotes, so a serialized command reads as typed. */
const unescapeJson = (text: string) => {
  const json = text.startsWith('{"');
  const whitespace: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
  return text.replace(/\\([\\"nrt])/g, (m, c: string) => (c in whitespace ? (json ? (whitespace[c] ?? m) : m) : c));
};

/** The first `.superpowers/sdd/<dir>/progress.md` path in the text, with `/` for any slash and quotes dropped. A path with spaces needs quotes. */
export const ledgerPathIn = (text: string): string | undefined => {
  const t = unescapeJson(text).replace(/\\+/g, "/");
  const start = /(?:\/|[\w.~][^\s"'<>=/]*\/)/.source;
  const quoted = new RegExp(String.raw`["']((?:${start}[^"']*?)?\.superpowers/sdd/[^/"']+/progress\.md)["']`).exec(t);
  if (quoted) return quoted[1] ?? undefined;
  const bare = String.raw`(?:^|[\s"'=>])((?:${start}[^\s"'<>=]*?)?\.superpowers/sdd/[^/\s"']+/progress\.md)(?![\w.-])`;
  return new RegExp(bare).exec(t)?.[1];
};

/** The script and plan of a `<path>task-done <plan> <N> ...` call, unquoted. */
export const taskDoneIn = (text: string): { script: string; plan: string } | undefined => {
  const m = unescapeJson(text).match(
    /(?:"([^"]*[/\\]task-done)"|'([^']*[/\\]task-done)'|([^\s"']*[/\\]task-done))\s+(?:"([^"]*)"|'([^']*)'|([^\s"']+))/,
  );
  if (!m) return undefined;
  return { script: m[1] ?? m[2] ?? m[3] ?? "", plan: m[4] ?? m[5] ?? m[6] ?? "" };
};

/** The sdd-workspace script that sits beside a task-done script's skill. */
export const workspaceScript = (taskDone: string): string =>
  taskDone.replace(/executing-plans[/\\]scripts[/\\]task-done$/, "subagent-driven-development/scripts/sdd-workspace");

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
  /** Continuations submitted since the person's last own prompt. */
  continuations: number;
};

export const enqueue = (st: State, job: () => Promise<void>) => {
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
    queue: Promise.resolve(),
    isInteractive: true,
    isRunning: false,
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

  on("command.run", { command: "breadcrumbs" }, async ($, e) => ({ text: await runCommand($, e.args) }));

  on("prompt.submit", async (_, e, next) => {
    // Only the person's own prompts (terminal or Remote Control) start the continuation count again.
    const kind = e.origin.kind;
    if (e.command === undefined && (kind === "composer" || kind === "bridge")) st.continuations = 0;
    return next(e);
  });

  on("turn.start", async (_, e, next) => {
    if (e.agentId === undefined) {
      st.turnId = e.turnId;
      st.isRunning = true;
    }
    return next(e);
  });

  on("turn.complete", async (_, e, next) => {
    const result = await next(e);
    if (e.agentId === undefined) st.isRunning = false;
    return result;
  });

  on("session.end", async (_, e, next) => {
    // anything still queued belongs to the conversation that is ending
    st.generation++;
    st.continuations = 0;
    return next(e);
  });
};
