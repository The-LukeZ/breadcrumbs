import { expect, mock, test } from "claude-code/testing";
import type { AgentInfo, On, SessionMessage } from "claude-code";
import type { Engine } from "claude-code/testing";
import { agentEntry, parseReply } from "./register";

const ROOT = "/repo";
const PROGRESS = `${ROOT}/.claude/breadcrumbs/PROGRESS.md`;
const IGNORE = `${ROOT}/.claude/breadcrumbs/.gitignore`;
const AGENT_LOG = `${ROOT}/.claude/breadcrumbs/agents/agent-1.md`;

const AGENT_MESSAGES: SessionMessage[] = [
  {
    role: "assistant",
    text: "",
    toolUses: [
      { tool_use_id: "u1", tool: "Edit", input: { file_path: "src/a.ts" } },
      { tool_use_id: "u2", tool: "Bash", input: { command: "bun test\n--watch" } },
      { tool_use_id: "u3", tool: "Read", input: { file_path: "src/b.ts" } },
    ],
  },
];

/** A listed subagent, as `$.agent.list()` gives it. */
const agent = (status: AgentInfo["status"], id = "agent-1") =>
  ({ id, type: "Explore", description: "find parser", status }) as AgentInfo;
/** The engine hands hooks absolute, platform-shaped paths: C:\repo\... on Windows. */
const norm = (p: string) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");

const USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

/** The engine beneath the plugin: files in memory, a scripted fork, recorded toasts and moves. */
const world = (on: On, forkReply: string, store: Record<string, unknown> = {}, agents: AgentInfo[] = []) => {
  mock.store(on, store);
  const files = new Map<string, string>();
  const toasts: string[] = [];
  const runs: (readonly string[])[] = [];
  const compactions: (string | undefined)[] = [];
  let toasted: () => void = () => {};
  const nextToast = () => new Promise<void>((resolve) => (toasted = resolve));

  on("session.root", () => ({ value: ROOT }));
  on("session.info", () => ({ value: { transcriptPath: "/t.jsonl", platform: "linux" } }) as never);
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
  on("fs.list", (_, e) => {
    const dir = `${norm(e.path ?? ROOT)}/`;
    const names = [...files.keys()].filter((p) => p.startsWith(dir) && !p.slice(dir.length).includes("/"));
    return {
      value: names.map((p) => ({ name: p.slice(dir.length), kind: "file", size: 0, mtimeMs: 0, isLink: false })),
    } as never;
  });
  on("agent.list", () => ({ value: agents }));
  on("session.messages", (_, e) => {
    if (e.agentId !== "agent-r") return { value: AGENT_MESSAGES } as never;
    // the resumed agent: its first run, then only the rows after the anchor
    const first = [
      {
        role: "assistant",
        text: "",
        uuid: "r1",
        toolUses: [{ tool_use_id: "a", tool: "Write", input: { file_path: "old.ts" } }],
      },
    ];
    const second = [
      {
        role: "assistant",
        text: "",
        uuid: "r2",
        toolUses: [{ tool_use_id: "b", tool: "Write", input: { file_path: "new.ts" } }],
      },
    ];
    return { value: e.after === "r1" ? second : first } as never;
  });
  on("process.run", (_, e) => {
    runs.push(e.argv);
    return { value: { exitCode: 1, stdout: "", stderr: "no mv here" } } as never;
  });
  on("model.fork", () => ({ value: { isAnswered: true, text: forkReply, usage: USAGE } }) as never);
  on("session.compact", (_, e) => {
    compactions.push(e.instructions);
    return { messages: [{ role: "user", text: "core summary", toolUses: [] }] };
  });
  on("turn.complete", (_, e) => ({ text: e.answer }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("ui.status", () => ({ value: undefined }));
  on("ui.toast", (_, e) => {
    toasts.push(e.text);
    toasted();
    return { value: undefined };
  });

  return { files, toasts, runs, nextToast, compactions };
};

const answer = { answer: "ok", durationMs: 1, isAborted: false, turnId: "t1", reason: "answer" } as const;

test("a DONE reply parses into status, title and bullets", async () => {
  const r = parseReply("STATUS: DONE\nTITLE: Add login form\n- wrote src/login.tsx\n- tests pass");
  expect(r.isDone).toBe(true);
  expect(r.title).toBe("Add login form");
  expect(r.body).toBe("- wrote src/login.tsx\n- tests pass");
});

test("a CONTINUE reply in markdown bold still parses", async () => {
  const r = parseReply("**STATUS:** CONTINUE\n**TITLE:** Refactor API\n\n- split routes");
  expect(r.isDone).toBe(false);
  expect(r.title).toBe("Refactor API");
  expect(r.body).toBe("- split routes");
});

test("a reply with no status line counts as CONTINUE", async () => {
  expect(parseReply("- did a thing").isDone).toBe(false);
});

test("a DONE turn logs the entry, writes .gitignore and clears the context to the log", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: DONE\nTITLE: Fix parser\n- patched src/parse.ts");
  const toast = w.nextToast();

  await $.turn.complete(answer);
  await clock.advance(1);
  await toast;

  expect(w.files.get(IGNORE)).toBe("*\n");
  expect(w.files.get(PROGRESS)).toContain("DONE · Fix parser");
  expect(w.files.get(PROGRESS)).toContain("- patched src/parse.ts");
  expect(w.compactions).toHaveLength(1);
  expect(w.compactions[0]).toContain("reproduced verbatim");
  expect(w.compactions[0]).toContain("- patched src/parse.ts");
  expect(w.toasts[0]).toContain("context cleared");
});

test("a CONTINUE turn logs the entry and keeps the context", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: CONTINUE\nTITLE: Big refactor\n- step 1 of 3");

  await $.turn.complete(answer);
  await clock.advance(1);
  for (let i = 0; i < 20 && !w.files.has(PROGRESS); i++) await clock.advance(1);

  expect(w.files.get(PROGRESS)).toContain("in progress · Big refactor");
  expect(w.compactions).toEqual([]);
  expect(w.toasts).toEqual([]);
});

test("a subagent entry lists changed files, commands and the report, not reads", async () => {
  const entry = agentEntry({ type: "Explore", description: "find parser" }, AGENT_MESSAGES, "Found it\nin src/a.ts");
  expect(entry).toContain("subagent Explore: find parser");
  expect(entry).toContain("- changed: src/a.ts");
  expect(entry).toContain("- ran: `bun test --watch`");
  expect(entry).toContain("- report: Found it in src/a.ts");
  expect(entry).not.toContain("src/b.ts");
});

test("a subagent's turn goes to its own log, not PROGRESS.md", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: DONE\nTITLE: x\n- y", {}, [agent("running")]);

  await $.turn.complete({ ...answer, agentId: "agent-1" });
  for (let i = 0; i < 20 && !w.files.has(AGENT_LOG); i++) await clock.advance(1);

  expect(w.files.get(AGENT_LOG)).toContain("- changed: src/a.ts");
  expect(w.files.has(PROGRESS)).toBe(false);
  expect(w.compactions).toEqual([]);
});

test("a resumed subagent logs only what its new run did", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "", {}, [agent("running", "agent-r")]);
  const log = `${ROOT}/.claude/breadcrumbs/agents/agent-r.md`;

  await $.turn.complete({ ...answer, agentId: "agent-r" });
  for (let i = 0; i < 20 && !w.files.has(log); i++) await clock.advance(1);
  await $.turn.complete({ ...answer, agentId: "agent-r", turnId: "t2" });
  for (let i = 0; i < 20 && !w.files.get(log)?.includes("resumed"); i++) await clock.advance(1);

  const second = (w.files.get(log) ?? "").split("(resumed)")[1] ?? "";
  expect(second).toContain("new.ts");
  expect(second).not.toContain("old.ts");
});

test("an agent no list names (a workflow's, an engine fork) is not logged", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "");

  await $.turn.complete({ ...answer, agentId: "agent-1" });
  await clock.advance(10);

  expect(w.files.size).toBe(0);
});

test("the next main turn merges a finished subagent's log into PROGRESS.md", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: CONTINUE\nTITLE: Main\n- main step", {}, [agent("completed")]);
  w.files.set(AGENT_LOG, "\n## 2026-11-29 10:00 · subagent Explore: find parser\n\n- changed: src/a.ts\n");

  await $.turn.complete(answer);
  for (let i = 0; i < 20 && !w.files.get(PROGRESS)?.includes("Main"); i++) await clock.advance(1);

  const progress = w.files.get(PROGRESS) ?? "";
  expect(progress).toContain("subagent Explore: find parser");
  expect(progress.indexOf("find parser")).toBeLessThan(progress.indexOf("Main"));
  // no rm in the test engine: the log is emptied instead
  expect(w.files.get(AGENT_LOG)).toBe("");
});

test("a running subagent's log stays apart until the session ends", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: CONTINUE\nTITLE: Main\n- main step", {}, [agent("running")]);
  w.files.set(AGENT_LOG, "## subagent entry\n");

  await $.turn.complete(answer);
  for (let i = 0; i < 20 && !w.files.has(PROGRESS); i++) await clock.advance(1);
  expect(w.files.get(PROGRESS)).not.toContain("subagent entry");

  await $.session.end({ reason: "clear", sessionId: "s1", resume: undefined as never });
  const archived = [...w.files.keys()].find((p) => /PROGRESS\.\d{8}-\d{6}\.md$/.test(p));
  expect(w.files.get(archived ?? "")).toContain("subagent entry");
});

test("/clear archives PROGRESS.md under a timestamp", async ($, on) => {
  const w = world(on, "");
  w.files.set(PROGRESS, "# Progress\n\n## entry\n");

  await $.session.end({ reason: "clear", sessionId: "s1", resume: undefined as never });

  expect(w.runs[0]?.[0]).toBe("mv");
  const archived = [...w.files.keys()].find((p) => /PROGRESS\.\d{8}-\d{6}\.md$/.test(p));
  expect(archived).toBeDefined();
  expect(w.files.get(archived ?? "")).toBe("# Progress\n\n## entry\n");
  expect(w.files.get(PROGRESS)).toBe("");
});

test("a resume leaves PROGRESS.md where it is", async ($, on) => {
  const w = world(on, "");
  w.files.set(PROGRESS, "# Progress\n");

  await $.session.end({ reason: "resume", sessionId: "s1", resume: undefined as never });

  expect(w.runs).toEqual([]);
  expect(w.files.size).toBe(1);
});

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
  world(on, "");

  expect(await slash($, "status")).toBe("breadcrumbs is on here (default)");
  expect(await slash($, "off")).toBe("Turned off for /repo. breadcrumbs is off here (project setting).");
  expect(await slash($, "reset")).toBe("Cleared the setting for /repo. breadcrumbs is on here (default).");
});

test("a project setting outranks the global one", async ($, on) => {
  world(on, "", { "enabled:project:/repo": true });

  expect(await slash($, "off --global")).toBe(
    "Turned off globally. breadcrumbs is on here (project setting); this project's own setting still applies.",
  );
  expect(await slash($, "reset")).toBe("Cleared the setting for /repo. breadcrumbs is off here (global setting).");
});

test("an unknown action prints the usage", async ($, on) => {
  world(on, "");

  expect(await slash($, "maybe")).toContain("Usage: /breadcrumbs");
});

test("a turn is not logged while breadcrumbs is off", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: DONE\nTITLE: x\n- y", { "enabled:global": false });

  await $.turn.complete(answer);
  await clock.advance(10);

  expect(w.files.size).toBe(0);
  expect(w.compactions).toEqual([]);
});
