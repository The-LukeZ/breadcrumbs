import { expect, mock, test } from "claude-code/testing";
import type { AgentInfo, On } from "claude-code";
import type { Engine, MockClock } from "claude-code/testing";
import {
  THRESHOLD,
  callText,
  clearInstructions,
  completedIn,
  continuationPrompt,
  endTurnNote,
  lastTask,
  ledgerHas,
  ledgerPathIn,
  ledgerPlan,
  normRoot,
  workspaceIn,
} from "./register";

const ROOT = "/repo";
const SID = "s1";
/** The engine hands hooks absolute, platform-shaped paths: C:\repo\... on Windows. */
const norm = (p: string) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");

type World = {
  store?: Record<string, unknown>;
  /** What the context holds, as `$.session.usage()` reports it. */
  tokens?: number;
  /** What compaction does: succeeds, is vetoed by another hook, or throws. */
  compact?: "ok" | "skip" | "reject";
  /** The listed subagents, read at every call. */
  agents?: AgentInfo[];
  /** `$.session.usage()` throws. */
  usage?: "throw";
  /** What `$.session.info()` gives as the platform; linux by default. */
  platform?: "windows" | "linux";
  /** `$.session.id()` throws. */
  id?: "throw";
};

/** The engine beneath the plugin: files in memory, recorded calls. */
const world = (on: On, opts: World = {}) => {
  mock.store(on, opts.store ?? {});
  const files = new Map<string, string>();
  const compactions: (string | undefined)[] = [];
  /** What the base Bash call prints. */
  const out = { text: "" };
  const toasts: string[] = [];

  on("session.root", () => ({ value: ROOT }));
  on("session.id", () => {
    if (opts.id === "throw") throw new Error("no session");
    return { value: SID };
  });
  on("session.info", () => ({ value: { transcriptPath: "", platform: opts.platform ?? "linux" } }) as never);
  on("fs.exists", (_, e) => {
    const p = norm(e.path);
    return { value: files.has(p) || [...files.keys()].some((f) => f.startsWith(`${p}/`)) };
  });
  on("fs.read", (_, e) => {
    const text = files.get(norm(e.path));
    if (text === undefined) throw new Error(`ENOENT ${e.path}`);
    return { value: text };
  });
  on("fs.write", (_, e) => {
    files.set(norm(e.path), e.text);
    return { value: undefined };
  });
  on("session.compact", (_, e) => {
    compactions.push(e.instructions);
    if (opts.compact === "skip") return { skip: "another plugin said no" } as never;
    if (opts.compact === "reject") throw new Error("a turn is running");
    return { messages: [{ role: "user", text: "core summary", toolUses: [] }] };
  });
  on("turn.start", (_, e) => ({ turnId: e.turnId }));
  on("turn.complete", (_, e) => ({ text: e.answer }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("command.register", () => ({ value: undefined }) as never);
  on("ui.status", () => ({ value: undefined }));
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("agent.list", () => ({ value: opts.agents ?? [] }));
  // every other tool answers plainly
  on("tool.call", () => ({ result: {}, text: out.text }) as never);
  on("session.usage", () => {
    if (opts.usage === "throw") throw new Error("no usage");
    return {
      value: { startedAt: 0, context: { tokens: opts.tokens ?? 150_000, window: 200_000 }, rateLimits: [] },
    } as never;
  });
  // the plugin's own continuations; a test's prompts pass through as typed
  const submits: string[] = [];
  on("prompt.submit", (_, e) => {
    if (e.origin.kind === "plugin") submits.push(e.text);
    return { text: e.text };
  });

  return { files, compactions, submits, out, toasts };
};

const answer = { answer: "ok", durationMs: 1, isAborted: false, turnId: "t1", reason: "answer" } as const;

test("project roots are keyed one way however they are spelled", async () => {
  expect(normRoot("C:\\Repo\\")).toBe("c:/repo");
  expect(normRoot("/home/me/Repo/")).toBe("/home/me/Repo");
  expect(normRoot("/")).toBe("/");
});

test("an ordinary session writes nothing, clears nothing and continues nothing", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);
  await $.turn.start({ text: "build it", turnId: "t1" });
  await $.tool.call({ tool: "Read", file_path: "a.ts" } as never);
  await $.turn.complete(answer);
  await clock.advance(20);
  expect([...w.files.keys()]).toEqual([]);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

// ---- /breadcrumbs

/** Runs `/breadcrumbs <args>` through the engine, as the person typing it would. */
const slash = async ($: Engine, args: string) =>
  (
    await $.command.run({
      command: "breadcrumbs",
      args,
      origin: { kind: "composer" },
      presentation: { isFullscreen: false, columns: 120 },
    })
  ).text;

test("/breadcrumbs off turns it off for this project only", async ($, on) => {
  world(on);

  expect(await slash($, "status")).toBe(
    "breadcrumbs is on here (default). No plan run. Clears plan runs at 100000 tokens.",
  );
  expect(await slash($, "off")).toBe("Turned off for /repo. breadcrumbs is off here (project setting).");
  expect(await slash($, "reset")).toBe("Cleared the setting for /repo. breadcrumbs is on here (default).");
});

test("a project setting outranks the global one", async ($, on) => {
  world(on, { store: { "enabled:project:/repo": true } });

  expect(await slash($, "off --global")).toBe(
    "Turned off globally. breadcrumbs is on here (project setting); this project's own setting still applies.",
  );
  expect(await slash($, "reset")).toBe("Cleared the setting for /repo. breadcrumbs is off here (global setting).");
});

test("an unknown action prints the usage", async ($, on) => {
  world(on);

  expect(await slash($, "maybe")).toContain("Usage: /breadcrumbs");
});

test("/breadcrumbs status without a plan run says so", async ($, on) => {
  world(on);
  const text = await slash($, "status");
  expect(text).toContain("No plan run.");
  expect(text).toContain("100000 tokens");
});

test("completion lines are found in commands and in task-done output", async () => {
  expect(completedIn('echo "Task 3: complete (commits a..b, review clean)" >> x')).toEqual([3]);
  expect(completedIn("ledger: Task 12: complete (commits a..b, tests: bun test -> pass)")).toEqual([12]);
  expect(completedIn("SubTask 4: complete")).toEqual([]);
  expect(completedIn("Task 2: completed? Task 2: complete")).toEqual([2]);
});

test("a ledger path is found in POSIX, Windows and JSON-escaped spellings", async () => {
  expect(ledgerPathIn("cat >> /repo/.superpowers/sdd/p/progress.md")).toBe("/repo/.superpowers/sdd/p/progress.md");
  expect(ledgerPathIn('Add-Content "C:\\\\r\\\\.superpowers\\\\sdd\\\\p\\\\progress.md"')).toBe(
    "C:/r/.superpowers/sdd/p/progress.md",
  );
  expect(ledgerPathIn('{"file_path":"C:/r/.superpowers/sdd/p/progress.md"}')).toBe(
    "C:/r/.superpowers/sdd/p/progress.md",
  );
  expect(ledgerPathIn("cat /repo/.superpowers/sdd/p/brief-3.md")).toBeUndefined();
});

test("ledgers and plans give their plan path, tasks and last task", async () => {
  const ledger = "# SDD ledger \u2014 plan: docs/plan.md\nTask 1: complete (x)\nTask 2: complete (y)\n";
  expect(ledgerPlan(ledger)).toBe("docs/plan.md");
  expect(ledgerHas(ledger, 2)).toBe(true);
  expect(ledgerHas(ledger, 3)).toBe(false);
  expect(lastTask("# P\n### Task 1: A\n### Task 7: B\n### Task 3: C\n")).toBe(7);
  expect(lastTask("# P\n")).toBeUndefined();
});

test("callText leaves out the reserved keys and reads the core text", async () => {
  expect(callText({ tool: "Bash", tool_use_id: "u", command: "ls" }, { result: {}, text: "out" })).toBe("ls\nout");
  expect(callText({ command: "ls", n: 3 }, { result: "raw" })).toBe("ls\nraw");
  expect(callText({}, { result: { a: 1 } })).toBe('\n{"a":1}');
});

test("ledger paths are found in a tool call's raw text", async () => {
  const call = (command: string, text = "") => callText({ tool: "Bash", command }, { text });
  const win = "C:\\repo\\new\\tmp\\.superpowers\\sdd\\p\\progress.md";
  const want = "C:/repo/new/tmp/.superpowers/sdd/p/progress.md";
  expect(ledgerPathIn(call("x", win))).toBe(want);
  expect(ledgerPathIn(call("Add-Content " + win + " y"))).toBe(want);
  expect(ledgerPathIn(call("echo x >>/repo/.superpowers/sdd/p/progress.md"))).toBe(
    "/repo/.superpowers/sdd/p/progress.md",
  );
  expect(ledgerPathIn(call("run --path=/r/.superpowers/sdd/p/progress.md"))).toBe("/r/.superpowers/sdd/p/progress.md");
  expect(ledgerPathIn(call("cat /r/.superpowers/sdd/p/progress.md.bak"))).toBeUndefined();
  expect(ledgerPathIn(call("cat /r/.superpowers/sdd/p/progress.mdx"))).toBeUndefined();
  expect(ledgerPathIn(call("cat repo/.superpowers/sdd/p/progress.md"))).toBe("repo/.superpowers/sdd/p/progress.md");
  expect(ledgerPathIn(call("cat sub/dir/.superpowers/sdd/p/progress.md"))).toBe(
    "sub/dir/.superpowers/sdd/p/progress.md",
  );
  expect(ledgerPathIn(call("cat <<EOF\nTask 1: complete\nEOF\n/repo/.superpowers/sdd/p/progress.md"))).toBe(
    "/repo/.superpowers/sdd/p/progress.md",
  );
  expect(ledgerPathIn(call("Add-Content 'C:\\Users\\John Doe\\r\\.superpowers\\sdd\\p\\progress.md' x"))).toBe(
    "C:/Users/John Doe/r/.superpowers/sdd/p/progress.md",
  );
});

test("a plan workspace is found bare, quoted, in a brief path and with either slash", async () => {
  expect(workspaceIn("x\nC:/r/.superpowers/sdd/p\n")).toBe("C:/r/.superpowers/sdd/p");
  expect(workspaceIn("brief: C:/r/.superpowers/sdd/p/task-1-brief.md\nbase: abc")).toBe("C:/r/.superpowers/sdd/p");
  expect(workspaceIn("cat C:\\r\\.superpowers\\sdd\\p\\progress.md")).toBe("C:/r/.superpowers/sdd/p");
  expect(workspaceIn("cat 'C:/Users/John Doe/r/.superpowers/sdd/my plan/progress.md'")).toBe(
    "C:/Users/John Doe/r/.superpowers/sdd/my plan",
  );
  expect(workspaceIn("ls .superpowers/sdd/p")).toBe(".superpowers/sdd/p");
  expect(workspaceIn("cat /r/.superpowers/sdd/.gitignore")).toBeUndefined();
  expect(workspaceIn("cat /r/.superpowers/progress.md")).toBeUndefined();
});

// ---- plan runs: detection and arming

const LEDGER = "/repo/.superpowers/sdd/p/progress.md";
const PLAN = "/repo/docs/p.md";
const HEAD = "# SDD ledger \u2014 plan: /repo/docs/p.md\n";
const SDD = "superpowers:subagent-driven-development";

/** A world with the plan and a ledger holding the given lines. */
const planWorld = (on: On, opts: World = {}, lines = "Task 1: complete (x)\n") => {
  const w = world(on, opts);
  w.files.set(PLAN, "# P\n### Task 1: a\n### Task 2: b\n### Task 3: c\n");
  w.files.set(LEDGER, HEAD + lines);
  return w;
};

const plan = ($: Engine, skill = "superpowers:executing-plans") => $.tool.call({ tool: "Skill", skill } as never);

const bash = ($: Engine, w: { out: { text: string } }, command: string, text = "", agentId?: string) => {
  w.out.text = text;
  return $.tool.call({ tool: "Bash", command, ...(agentId ? { agentId } : {}) } as never);
};

const append = (n: number) => `echo "Task ${n}: complete (x)" >> ${LEDGER}`;

test("an SDD append at 150k arms the clear and the result carries the note", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, append(1));
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
  expect(endTurnNote(1, 150_000)).toBe(
    "breadcrumbs: Task 1 is in the ledger and the context holds 150000 tokens. End your turn now. Breadcrumbs will clear the context and continue the plan from the ledger.",
  );
});

test("/breadcrumbs status names the plan run and its last task", async ($, on) => {
  const w = planWorld(on);
  await plan($);
  expect(await slash($, "status")).toContain("Plan run: superpowers:executing-plans, plan unknown, last task none.");
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, append(1));
  expect(await slash($, "status")).toContain(
    "Plan run: superpowers:executing-plans, plan /repo/docs/p.md, last task 1.",
  );
});

test("every later main tool call in the armed turn is denied with the note", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, append(1));
  const r = await $.tool.call({ tool: "Read", file_path: "a.ts" } as never);
  expect(r.deny).toBe(endTurnNote(1, 150_000));
  const sub = await $.tool.call({ tool: "Read", file_path: "a.ts", agentId: "a1" } as never);
  expect(sub.deny).toBeUndefined();
});

test("below 100,000 tokens a ledger line arms nothing", async ($, on) => {
  const w = planWorld(on, { tokens: THRESHOLD - 1 });
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, append(1));
  expect(r.context).toBeUndefined();
  expect((await $.tool.call({ tool: "Read", file_path: "a.ts" } as never)).deny).toBeUndefined();
});

test("exactly 100,000 tokens arms the clear", async ($, on) => {
  const w = planWorld(on, { tokens: THRESHOLD });
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  expect((await bash($, w, append(1))).context).toEqual([endTurnNote(1, 100_000)]);
});

test("without a plan run a ledger line does nothing", async ($, on) => {
  const w = planWorld(on);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, append(1));
  expect(r.context).toBeUndefined();
  expect((await $.tool.call({ tool: "Read", file_path: "a.ts" } as never)).deny).toBeUndefined();
});

test("a plan run started by the slash command counts too", async ($, on) => {
  const w = planWorld(on);
  await $.prompt.submit({
    text: "/superpowers:executing-plans",
    origin: { kind: "composer" },
    command: { name: "superpowers:executing-plans", args: "" },
  } as never);
  await $.turn.start({ text: "go", turnId: "t1" });
  expect((await bash($, w, append(1))).context).toEqual([endTurnNote(1, 150_000)]);
});

test("a line the ledger does not hold does not arm", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, append(2));
  expect(r.context).toBeUndefined();
});

const TASK_DONE = "/s/executing-plans/scripts/task-done /repo/docs/p.md 1 abc -- bun test";
const SETUP = "bash /s/subagent-driven-development/scripts/sdd-workspace /repo/docs/p.md";

test("executing-plans: the workspace sdd-workspace printed holds the ledger task-done wrote", async ($, on) => {
  const w = planWorld(on);
  await plan($);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, SETUP, "C:/repo/.superpowers/sdd/p");
  const r = await bash($, w, TASK_DONE, "ledger: Task 1: complete (...)");
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
});

test("executing-plans: a brief path from task-start records the workspace", async ($, on) => {
  const w = planWorld(on);
  await plan($);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash(
    $,
    w,
    "/s/executing-plans/scripts/task-start /repo/docs/p.md 1",
    "brief: .superpowers/sdd/p/task-1-brief.md\nbase: abc",
  );
  const r = await bash($, w, TASK_DONE, "ledger: Task 1: complete (...)");
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
});

test("executing-plans: the next task-done finds the same workspace", async ($, on) => {
  const w = planWorld(on, {}, "Task 1: complete (x)\nTask 2: complete (y)\n");
  await plan($);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, SETUP, "C:/repo/.superpowers/sdd/p");
  await bash($, w, TASK_DONE, "ledger: Task 1: complete (...)");
  await $.turn.start({ text: "next", turnId: "t2" });
  const r = await bash($, w, TASK_DONE.replace(" 1 ", " 2 "), "ledger: Task 2: complete (...)");
  expect(r.context).toEqual([endTurnNote(2, 150_000)]);
});

test("task-done output with no workspace seen arms nothing", async ($, on) => {
  const w = planWorld(on);
  await plan($);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, TASK_DONE, "ledger: Task 1: complete (...)");
  expect(r.context).toBeUndefined();
  expect(r.deny).toBeUndefined();
});

test("a Windows ledger path in a PowerShell command is read", async ($, on) => {
  const w = planWorld(on);
  await plan($);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, 'Add-Content "C:\\repo\\.superpowers\\sdd\\p\\progress.md" "Task 1: complete (x)"');
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
});

test("the same task line twice arms once", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, append(1));
  await $.turn.start({ text: "again", turnId: "t2" });
  const r = await bash($, w, append(1));
  expect(r.context).toBeUndefined();
});

test("an Edit of a ledger path with spaces is read from its file_path", async ($, on) => {
  const w = planWorld(on);
  w.files.set("/Users/John Doe/repo/.superpowers/sdd/p/progress.md", HEAD + "Task 1: complete (x)\n");
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await $.tool.call({
    tool: "Edit",
    file_path: "C:/Users/John Doe/repo/.superpowers/sdd/p/progress.md",
    old_string: HEAD,
    new_string: HEAD + "Task 1: complete (x)\n",
  } as never);
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
});

test("on Windows an MSYS ledger path is read as a drive path", async ($, on) => {
  const w = planWorld(on, { platform: "windows" });
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, 'echo "Task 1: complete (x)" >> /c/repo/.superpowers/sdd/p/progress.md');
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
  expect(await slash($, "status")).toContain("last task 1.");
});

test("elsewhere a path like /c/... is left as it is", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, 'echo "Task 1: complete (x)" >> /c/repo/.superpowers/sdd/p/progress.md');
  expect(r.context).toBeUndefined();
});

const OTHER = "/repo/.superpowers/sdd/q/progress.md";
const OTHER_HEAD = "# SDD ledger \u2014 plan: /repo/docs/q.md\n";

test("another plan's ledger named after the run's own is ignored", async ($, on) => {
  const opts: World = { tokens: THRESHOLD - 1 };
  const w = planWorld(on, opts);
  w.files.set(OTHER, OTHER_HEAD + "Task 2: complete (z)\n");
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, append(1));
  opts.tokens = 150_000;
  const r = await bash($, w, `cat ${OTHER}`, "Task 2: complete (z)");
  expect(r.context).toBeUndefined();
  expect(await slash($, "status")).toContain(`plan ${PLAN}, last task 1.`);
});

test("a ledger whose plan differs from the run's is ignored", async ($, on) => {
  const opts: World = { tokens: THRESHOLD - 1 };
  const w = planWorld(on, opts);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, append(1));
  w.files.set(LEDGER, OTHER_HEAD + "Task 1: complete (x)\nTask 2: complete (z)\n");
  opts.tokens = 150_000;
  expect((await bash($, w, append(2))).context).toBeUndefined();
  expect(await slash($, "status")).toContain(`plan ${PLAN}, last task 1.`);
});

test("another plan's workspace named after the run's ledger is ignored", async ($, on) => {
  const opts: World = { tokens: THRESHOLD - 1 };
  const w = planWorld(on, opts, "Task 1: complete (x)\nTask 2: complete (y)\n");
  w.files.set(OTHER, OTHER_HEAD + "Task 2: complete (z)\n");
  await plan($);
  await $.turn.start({ text: "go", turnId: "t1" });
  await bash($, w, SETUP, "C:/repo/.superpowers/sdd/p");
  await bash($, w, TASK_DONE, "ledger: Task 1: complete (...)");
  await bash($, w, "ls", "C:/repo/.superpowers/sdd/q");
  opts.tokens = 150_000;
  const r = await bash($, w, TASK_DONE.replace(" 1 ", " 2 "), "ledger: Task 2: complete (...)");
  expect(r.context).toEqual([endTurnNote(2, 150_000)]);
  expect(await slash($, "status")).toContain(`plan ${PLAN}, last task 2.`);
});

test("off, -p and subagents arm nothing", async ($, on) => {
  const off = planWorld(on, { store: { "enabled:global": false } });
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  expect((await bash($, off, append(1))).context).toBeUndefined();
  expect((await $.tool.call({ tool: "Read", file_path: "a.ts" } as never)).deny).toBeUndefined();
});

test("-p arms nothing", async ($, on) => {
  const w = planWorld(on);
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: false });
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  expect((await bash($, w, append(1))).context).toBeUndefined();
});

test("a subagent's ledger line arms nothing", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  expect((await bash($, w, append(1), "", "a1")).context).toBeUndefined();
  expect((await $.tool.call({ tool: "Read", file_path: "a.ts" } as never)).deny).toBeUndefined();
});

// ---- clear, continue and cancel

/** A listed subagent, as `$.agent.list()` gives it. */
const agent = (status: AgentInfo["status"], id = "agent-1") =>
  ({ id, type: "Explore", description: "find parser", status }) as AgentInfo;
const RUN = { skill: SDD, plan: PLAN, ledger: LEDGER };
const end = (reason: "clear" | "prompt_input_exit" | "resume") =>
  ({ reason, sessionId: SID, resume: undefined as never }) as const;
const done = (turnId: string) => ({ ...answer, turnId });

/** Moves the clock until `pred` holds; the detached work runs on its waits. */
const until = async (clock: MockClock, pred: () => boolean) => {
  for (let i = 0; i < 50 && !pred(); i++) await clock.advance(1);
};

/** A turn in which the ledger line for task `n` arms the clear. */
const armTurn = async ($: Engine, w: { out: { text: string } }, turnId: string, n = 1) => {
  await $.turn.start({ text: "go", turnId });
  await bash($, w, append(n));
};

/** A prompt as the engine raises it: `origin` and `turnId` are the engine's to stamp. */
const prompt = ($: Engine, text: string, kind: string, turnId?: string) =>
  $.prompt.submit({ text, origin: { kind }, wait: false, ...(turnId ? { turnId } : {}) } as never);

test("the clear texts follow the brief verbatim", async () => {
  expect(clearInstructions(RUN, 2, false)).toBe(
    [
      "Write the summary as exactly these lines and nothing else:",
      `Plan run under ${SDD}.`,
      `Plan: ${PLAN}`,
      `Ledger: ${LEDGER}`,
      "Last completed task: Task 2.",
      "Read the ledger and `git log`, then continue with the next task.",
    ].join("\n"),
  );
  expect(continuationPrompt({ skill: SDD, ledger: LEDGER }, 3, true)).toBe(
    [
      `breadcrumbs cleared the context after Task 3. You are still running the plan under ${SDD}; do not invoke the skill again.`,
      "Plan: see the ledger's first line",
      `Ledger: ${LEDGER}`,
      "Read the ledger and `git log`, then run the skill's final review of the whole branch.",
    ].join("\n"),
  );
});

test("the armed turn's end clears to the few lines and continues", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions).toEqual([clearInstructions(RUN, 1, false)]);
  expect(w.submits).toEqual([continuationPrompt(RUN, 1, false)]);
});

test("the last task's clear names the final review", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on, {}, "Task 3: complete (x)\n");
  await plan($, SDD);
  await armTurn($, w, "t1", 3);
  await $.turn.complete(done("t1"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions[0]).toContain("final review");
  expect(w.submits[0]).toContain("final review");
});

test("a relative plan path in the ledger resolves against the root", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  w.files.set(LEDGER, "# SDD ledger \u2014 plan: docs/p.md\nTask 3: complete (x)\n");
  await plan($, SDD);
  await armTurn($, w, "t1", 3);
  await $.turn.complete(done("t1"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions[0]).toContain("final review");
  expect(w.submits[0]).toContain("final review");
  expect(w.submits[0]).toContain(`Plan: ${PLAN}`);
});

test("a relative ledger path resolves against the root", async ($, on) => {
  const w = planWorld(on);
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, 'echo "Task 1: complete (x)" >> .superpowers/sdd/p/progress.md');
  expect(r.context).toEqual([endTurnNote(1, 150_000)]);
});

test("a turn end with a live subagent waits; the next one without clears once", async ($, on) => {
  const clock = mock.clock(on);
  const opts: World = { agents: [agent("running")] };
  const w = planWorld(on, opts);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  opts.agents = [agent("completed")];
  await $.turn.start({ text: "result", turnId: "t2" });
  await $.turn.complete(done("t2"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions).toHaveLength(1);
  await $.turn.start({ text: "more", turnId: "t3" });
  await $.turn.complete(done("t3"));
  await clock.advance(20);
  expect(w.compactions).toHaveLength(1);
  expect(w.submits).toHaveLength(1);
});

test("a held clear is dropped when a later turn made a main tool call", async ($, on) => {
  const clock = mock.clock(on);
  const opts: World = { agents: [agent("running")] };
  const w = planWorld(on, opts);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  await $.turn.start({ text: "result", turnId: "t2" });
  await $.tool.call({ tool: "Read", file_path: "a.ts" } as never);
  opts.agents = [agent("completed")];
  await $.turn.complete(done("t2"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

test("a held clear lands after a later turn with no tool calls", async ($, on) => {
  const clock = mock.clock(on);
  const opts: World = { agents: [agent("running")] };
  const w = planWorld(on, opts);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  await $.turn.start({ text: "result", turnId: "t2" });
  await $.tool.call({ tool: "Read", file_path: "a.ts", agentId: "a1" } as never);
  opts.agents = [agent("completed")];
  await $.turn.complete(done("t2"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions).toHaveLength(1);
  expect(w.submits).toHaveLength(1);
});

test("idle agents do not hold the clear", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on, { agents: [agent("idle")] });
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions).toHaveLength(1);
});

test("the person's prompt into the armed turn lifts the denies and drops the clear", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await prompt($, "wait, use sqlite", "composer", "t1");
  expect((await $.tool.call({ tool: "Read", file_path: "a.ts" } as never)).deny).toBeUndefined();
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

test("the person's prompt after the armed turn drops the clear", async ($, on) => {
  const clock = mock.clock(on);
  const opts: World = { agents: [agent("running")] };
  const w = planWorld(on, opts);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  await prompt($, "stop", "bridge");
  opts.agents = [];
  await $.turn.start({ text: "stop", turnId: "t2" });
  await $.turn.complete(done("t2"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

test("Esc on the armed turn drops the clear", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete({ ...done("t1"), reason: "aborted", isAborted: true });
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
  await $.turn.start({ text: "again", turnId: "t2" });
  await $.turn.complete(done("t2"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
});

test("a skipped compaction continues nothing and disarms", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on, { compact: "skip" });
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await until(clock, () => w.compactions.length === 1);
  await clock.advance(20);
  expect(w.submits).toEqual([]);
  expect(w.toasts.at(-1)).toContain("another plugin said no");
  await $.turn.start({ text: "next", turnId: "t2" });
  await $.turn.complete(done("t2"));
  await clock.advance(20);
  expect(w.compactions).toHaveLength(1);
});

test("a rejecting compaction keeps the clear for the next turn end", async ($, on) => {
  const clock = mock.clock(on);
  const opts: World = { compact: "reject" };
  const w = planWorld(on, opts);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.turn.complete(done("t1"));
  await until(clock, () => w.compactions.length === 1);
  await clock.advance(20);
  expect(w.submits).toEqual([]);
  opts.compact = "ok";
  await $.turn.start({ text: "other", turnId: "t2" });
  await $.turn.complete(done("t2"));
  await until(clock, () => w.submits.length === 1);
  expect(w.compactions).toHaveLength(2);
});

test("25 continuations in a row stop; the person's prompt resets the count", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  await plan($, SDD);
  const round = async (i: number) => {
    w.files.set(LEDGER, HEAD + Array.from({ length: i }, (_, k) => `Task ${k + 1}: complete (x)\n`).join(""));
    await armTurn($, w, `t${i}`, i);
    await $.turn.complete(done(`t${i}`));
    await until(clock, () => w.compactions.length === i);
    await clock.advance(5);
  };
  for (let i = 1; i <= 26; i++) await round(i);
  expect(w.submits).toHaveLength(25);
  expect(w.toasts.at(-1)).toContain("25");
  await prompt($, "go on", "composer");
  await round(27);
  expect(w.submits).toHaveLength(26);
});

test("a session end drops the run and the clear", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  await plan($, SDD);
  await armTurn($, w, "t1");
  await $.session.end(end("clear"));
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
  await $.turn.start({ text: "go", turnId: "t2" });
  expect((await bash($, w, append(1))).context).toBeUndefined();
});

test("a throw in the detached clear is caught", async ($, on) => {
  const clock = mock.clock(on);
  const opts: World = {};
  const w = planWorld(on, opts);
  await plan($, SDD);
  await armTurn($, w, "t1");
  opts.id = "throw";
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
});

test("a removed ledger ends the plan run", async ($, on) => {
  const clock = mock.clock(on);
  const w = planWorld(on);
  await plan($, SDD);
  await armTurn($, w, "t1");
  w.files.delete(LEDGER);
  await $.turn.complete(done("t1"));
  await clock.advance(20);
  expect(w.compactions).toEqual([]);
  w.files.set(LEDGER, HEAD + "Task 2: complete (x)\n");
  await $.turn.start({ text: "next", turnId: "t2" });
  expect((await bash($, w, append(2))).context).toBeUndefined();
});

test("a failure in ledger detection returns the tool's result unchanged", async ($, on) => {
  const w = planWorld(on, { usage: "throw" });
  await plan($, SDD);
  await $.turn.start({ text: "go", turnId: "t1" });
  const r = await bash($, w, append(1), "printed");
  expect(r.deny).toBeUndefined();
  expect(r.context).toBeUndefined();
});
