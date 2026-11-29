import { expect, mock, test } from "claude-code/testing";
import type { AgentInfo, On, SessionMessage } from "claude-code";
import type { Engine, MockClock } from "claude-code/testing";
import { agentEntry, clearInstructions, normRoot, parseReply, trimLog, withCheckpoint } from "./register";

const ROOT = "/repo";
const BC = `${ROOT}/.claude/breadcrumbs`;
const PROGRESS = `${BC}/PROGRESS.md`;
const IGNORE = `${BC}/.gitignore`;
const SID = "s1";
const AGENT_LOG = `${BC}/agents/${SID}--agent-1.md`;
/** A log this session owns, as the plugin writes its head. */
const OWN = `# Progress\n<!-- breadcrumbs session ${SID} -->\n`;
const ARCHIVE_RE = /PROGRESS\.\d{8}-\d{6}(-\d+)?\.md$/;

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

/** What the next scripted model step answers. */
const step: { answer: string; tools: { id: string; name: string; input: unknown }[] } = { answer: "", tools: [] };

type World = {
  fork?: string | { isAnswered: false; reason: string };
  store?: Record<string, unknown>;
  agents?: AgentInfo[];
  /** How process.run behaves: exits 1, does the move or delete, or rejects. */
  run?: "fail" | "ok" | "reject";
  platform?: "linux" | "windows";
  compact?: "ok" | "skip";
};

/** The engine beneath the plugin: files in memory, a scripted fork, recorded calls. */
const world = (on: On, opts: World = {}) => {
  mock.store(on, opts.store ?? {});
  const files = new Map<string, string>();
  const mtimes = new Map<string, number>();
  let tick = 0;
  const put = (p: string, text: string) => {
    files.set(p, text);
    mtimes.set(p, ++tick);
  };
  const toasts: string[] = [];
  const runs: (readonly string[])[] = [];
  const compactions: (string | undefined)[] = [];
  const reads: Record<string, unknown>[] = [];
  const calls = { fork: 0, list: 0 };
  const s = { sessionId: SID };

  on("session.root", () => ({ value: ROOT }));
  on("session.id", () => ({ value: s.sessionId }));
  on("session.info", () => ({ value: { transcriptPath: "/t.jsonl", platform: opts.platform ?? "linux" } }) as never);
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
    put(norm(e.path), e.text);
    return { value: undefined };
  });
  on("fs.list", (_, e) => {
    const dir = `${norm(e.path ?? ROOT)}/`;
    const names = [...files.keys()].filter((p) => p.startsWith(dir) && !p.slice(dir.length).includes("/"));
    return {
      value: names.map((p) => ({
        name: p.slice(dir.length),
        kind: "file",
        size: (files.get(p) ?? "").length,
        mtimeMs: mtimes.get(p) ?? 0,
        isLink: false,
      })),
    } as never;
  });
  on("agent.list", () => {
    calls.list++;
    return { value: opts.agents ?? [] };
  });
  on("session.messages", (_, e) => {
    reads.push({ ...e });
    if (e.agentId === "agent-d") return { value: { deny: "no transcript" } } as never;
    if (e.agentId !== "agent-r") return { value: AGENT_MESSAGES } as never;
    // the resumed agent: its first run, then only the rows after the anchor
    const row = (uuid: string, path: string) => ({
      role: "assistant",
      text: "",
      uuid,
      toolUses: [{ tool_use_id: uuid, tool: "Write", input: { file_path: path } }],
    });
    return { value: e.after === "r1" ? [row("r2", "new.ts")] : [row("r1", "old.ts")] } as never;
  });
  on("process.run", (_, e) => {
    runs.push(e.argv);
    if (opts.run === "reject") throw new Error("spawn failed");
    if (opts.run !== "ok") return { value: { exitCode: 1, stdout: "", stderr: "no shell here" } } as never;
    const cwd = norm(e.init?.cwd ?? ROOT);
    const args = e.argv.filter((a) => !a.startsWith("/") && !a.startsWith("-"));
    if (args.includes("mv") || args.includes("move")) {
      const [from, to] = args.slice(-2).map((a) => `${cwd}/${a}`);
      put(to ?? "", files.get(from ?? "") ?? "");
      files.delete(from ?? "");
    } else {
      for (const a of args.slice(args.includes("del") ? 2 : 1)) files.delete(`${cwd}/${a.replace(/\\/g, "/")}`);
    }
    return { value: { exitCode: 0, stdout: "", stderr: "" } } as never;
  });
  on("model.fork", () => {
    calls.fork++;
    const f = opts.fork ?? "STATUS: CONTINUE\nTITLE: x\n- y";
    return { value: typeof f === "string" ? { isAnswered: true, text: f, usage: USAGE } : f } as never;
  });
  on("session.compact", (_, e) => {
    compactions.push(e.instructions);
    if (opts.compact === "skip") return { skip: "another plugin said no" } as never;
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
  // every other tool answers plainly, beneath the plugin's tool.call hooks
  on("tool.call", () => ({ result: "ok" }) as never);
  // the model's response to each step, as the test scripted it
  on("turn.step", async function* (_, e) {
    yield { kind: "text", index: 0, text: step.answer } as never;
    for (const [i, t] of step.tools.entries()) yield { kind: "tool", index: i + 1, id: t.id, name: t.name } as never;
    return {
      turnId: e.turnId,
      index: e.index,
      answer: step.answer,
      toolUses: step.tools,
      stopReason: "tool_use",
      usage: USAGE,
    } as never;
  });
  // the engine's own pool, beneath the plugin's tool.list hook
  on("tool.list", () => ({ value: [] }));
  // the plugin's own continuations; a test's prompts pass through as typed
  const submits: string[] = [];
  on("prompt.submit", (_, e) => {
    if (e.origin.kind === "plugin") submits.push(e.text);
    return { text: e.text };
  });

  return { files, toasts, runs, compactions, reads, calls, s, put, submits };
};

const answer = { answer: "ok", durationMs: 1, isAborted: false, turnId: "t1", reason: "answer" } as const;
const end = (reason: "clear" | "prompt_input_exit" | "resume") =>
  ({ reason, sessionId: SID, resume: undefined as never }) as const;

/** Moves the clock until `done` holds; the detached work runs on its waits. */
const until = async (clock: MockClock, done: () => boolean) => {
  for (let i = 0; i < 50 && !done(); i++) await clock.advance(1);
};
const archived = (files: Map<string, string>) => [...files.keys()].filter((p) => ARCHIVE_RE.test(p));

// ---- parsing and formatting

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

test("an echoed format line reads as CONTINUE, and only the first status line counts", async () => {
  expect(parseReply("STATUS: DONE or CONTINUE\nTITLE: x").isDone).toBe(false);
  expect(parseReply("STATUS: CONTINUE\nSTATUS: DONE").isDone).toBe(false);
  expect(parseReply("STATUS: DONE.\nTITLE: x").isDone).toBe(true);
});

test("a subagent entry lists changed files, commands and the report, not reads", async () => {
  const entry = agentEntry({ type: "Explore", description: "find parser" }, AGENT_MESSAGES, "Found it\nin src/a.ts");
  expect(entry).toContain("subagent Explore: find parser");
  expect(entry).toContain("- changed: src/a.ts");
  expect(entry).toContain("- ran: `bun test --watch`");
  expect(entry).toContain("- report: Found it in src/a.ts");
  expect(entry).not.toContain("src/b.ts");
});

test("a long log is handed over with older entries as titles only", async () => {
  const entries = Array.from({ length: 12 }, (_, i) => `## entry ${i}\n\n- body ${i}`).join("\n\n");
  const log = trimLog(`${OWN}\n${entries}\n`);
  expect(log).not.toContain("breadcrumbs session");
  expect(log).toContain("- entry 0\n- entry 1");
  expect(log).not.toContain("- body 1\n");
  expect(log).toContain("## entry 11\n\n- body 11");
  expect(log.startsWith("# Progress")).toBe(true);
  expect(clearInstructions(`${OWN}\n${entries}`)).toContain(`(${log.length} characters)`);
});

test("a clear pins the original request above the log, untrimmed", async () => {
  const entries = Array.from({ length: 12 }, (_, i) => `## entry ${i}\n\n- body ${i}`).join("\n\n");
  const log = `${OWN}\n${entries}\n`;
  const pinned = clearInstructions(log, "Read PLAN.md and implement it");
  const block = "<original-request>\nRead PLAN.md and implement it\n</original-request>";
  expect(pinned).toContain(block);
  expect(pinned.indexOf(block)).toBeLessThan(pinned.indexOf("<progress-log>"));
  expect(pinned).toContain("original request");
  expect(pinned).toContain("verbatim");
  expect(clearInstructions(log)).not.toContain("<original-request>");
  expect(clearInstructions(log, "  ")).not.toContain("<original-request>");
});

test("project roots are keyed one way however they are spelled", async () => {
  expect(normRoot("C:\\Repo\\")).toBe("c:/repo");
  expect(normRoot("/home/me/Repo/")).toBe("/home/me/Repo");
  expect(normRoot("/")).toBe("/");
});

// ---- main thread

test("a DONE turn logs the entry, writes .gitignore and clears the context to the log", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: Fix parser\n- patched src/parse.ts" });

  await $.turn.complete(answer);
  await until(clock, () => w.toasts.length > 0);

  expect(w.files.get(IGNORE)).toBe("*\n");
  expect(w.files.get(PROGRESS)).toContain(`<!-- breadcrumbs session ${SID} -->`);
  expect(w.files.get(PROGRESS)).toContain("DONE · Fix parser");
  expect(w.compactions).toHaveLength(1);
  expect(w.compactions[0]).toContain("reproduced verbatim");
  expect(w.compactions[0]).toContain("- patched src/parse.ts");
  expect(w.toasts[0]).toContain("context cleared");
});

test("a CONTINUE turn logs the entry and keeps the context", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: CONTINUE\nTITLE: Big refactor\n- step 1 of 3" });

  await $.turn.complete(answer);
  await until(clock, () => w.files.has(PROGRESS));

  expect(w.files.get(PROGRESS)).toContain("in progress · Big refactor");
  expect(w.compactions).toEqual([]);
  expect(w.toasts).toEqual([]);
});

test("a fork error is toasted; nothing to fork is silent", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: { isAnswered: false, reason: "api-error" } });

  await $.turn.complete(answer);
  await until(clock, () => w.toasts.length > 0);
  expect(w.toasts[0]).toContain("no summary (api-error)");
  expect(w.files.has(PROGRESS)).toBe(false);
});

test("a compaction another hook skips keeps the context and says so", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: x\n- y", compact: "skip" });

  await $.turn.complete(answer);
  await until(clock, () => w.toasts.length > 0);
  expect(w.toasts[0]).toContain("context kept (another plugin said no)");
});

test("a DONE from before a newer turn does not clear that turn", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: x\n- y" });

  await $.turn.complete(answer);
  await $.turn.start({ text: "next", turnId: "t2" });
  await until(clock, () => w.toasts.length > 0);

  expect(w.files.get(PROGRESS)).toContain("DONE · x");
  expect(w.compactions).toEqual([]);
  expect(w.toasts[0]).toContain("a newer turn started");
});

test("two turns in a row log two entries, one after the other", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.complete(answer);
  await $.turn.complete({ ...answer, turnId: "t2" });
  await until(clock, () => w.calls.fork === 2 && (w.files.get(PROGRESS)?.split("in progress").length ?? 0) === 3);

  expect(w.files.get(PROGRESS)?.split("in progress · x")).toHaveLength(3);
});

test("a /clear while the entry is being written keeps it out of the new log", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: x\n- y" });

  await $.turn.complete(answer);
  await $.session.end(end("clear"));
  w.s.sessionId = "s2";
  await clock.advance(20);

  expect(w.files.has(PROGRESS)).toBe(false);
  expect(w.compactions).toEqual([]);
});

test("a log another session left is archived before this session writes", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);
  w.put(PROGRESS, "# Progress\n<!-- breadcrumbs session old -->\n\n## old entry\n");

  await $.turn.complete(answer);
  await until(clock, () => w.files.get(PROGRESS)?.includes(SID) ?? false);

  expect(w.files.get(PROGRESS)).not.toContain("old entry");
  expect(w.files.get(archived(w.files)[0] ?? "")).toContain("old entry");
});

test("a turn is not logged while breadcrumbs is off", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: x\n- y", store: { "enabled:global": false } });

  await $.turn.complete(answer);
  await $.turn.complete({ ...answer, agentId: "agent-1" });
  await clock.advance(20);

  // the setting stops it before any work: no fork, no agent lookup
  expect(w.calls).toEqual({ fork: 0, list: 0 });
  expect(w.files.size).toBe(0);
});

test("a -p run logs nothing", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.session.start({ cwd: ROOT, surface: null, isInteractive: false });
  await $.turn.complete(answer);
  await clock.advance(20);

  expect(w.calls.fork).toBe(0);
  expect(w.files.has(PROGRESS)).toBe(false);
});

// ---- checkpoints

type Checkpoint = { title: string; summary: string; status: "part" | "done"; next?: string; agentId?: string };
const checkpoint = ($: Engine, input: Checkpoint) => $.tool.call({ tool: "Checkpoint", ...input } as never);
const PART: Checkpoint = { title: "Repo", summary: "- added repo.ts", status: "part", next: "handlers" };
const TOOL = { name: "Read", description: "reads", mcp: false };

// The test kit raises no tool.list; the hook's answer is withCheckpoint, its gate the same
// one tool.call refuses on. That the engine takes the entry is the live check's to show.
test("the Checkpoint tool joins the pool only while offered, once", async () => {
  const on = withCheckpoint([TOOL], true);
  expect(on.map((t) => t.name)).toEqual(["Read", "Checkpoint"]);
  expect(on[1]?.inputSchema).toMatchObject({ required: ["title", "summary", "status"] });
  expect(withCheckpoint(on, true).filter((t) => t.name === "Checkpoint")).toHaveLength(1);
  expect(withCheckpoint([TOOL], false)).toEqual([TOOL]);
});

test("a checkpoint call is refused while off or in a -p run", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { store: { "enabled:global": false } });

  expect((await checkpoint($, PART)).deny).toContain("off");
  await slash($, "reset --global");
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: false });
  expect((await checkpoint($, PART)).deny).toContain("interactive");
  await clock.advance(20);

  expect(w.files.has(PROGRESS)).toBe(false);
});

test("/breadcrumbs off refuses later checkpoint calls", async ($, on) => {
  world(on);
  await slash($, "off");
  expect((await checkpoint($, PART)).deny).toContain("off");
});

test("a checkpoint call logs the entry and asks the model to end its turn", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "build it", turnId: "t1" });
  const r = await checkpoint($, PART);
  await until(clock, () => w.files.has(PROGRESS));

  expect(r.result).toContain("End your turn now");
  const log = w.files.get(PROGRESS) ?? "";
  expect(log).toContain("part · Repo");
  expect(log).toContain("- added repo.ts");
  expect(log).toContain("- next: handlers");
  expect(w.calls.fork).toBe(0);
});

test("a subagent's checkpoint call is refused", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  const r = await checkpoint($, { ...PART, agentId: "agent-1" });
  await clock.advance(20);

  expect(r.deny).toContain("main conversation only");
  expect(w.files.has(PROGRESS)).toBe(false);
});

test("an invalid checkpoint call is refused and logs nothing", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  expect((await checkpoint($, { ...PART, next: undefined })).deny).toContain("next");
  expect((await checkpoint($, { ...PART, title: " " })).deny).toContain("title");
  expect((await checkpoint($, { ...PART, summary: "" })).deny).toContain("summary");
  expect((await checkpoint($, { ...PART, status: "maybe" as never })).deny).toContain("status");
  await clock.advance(20);

  expect(w.files.has(PROGRESS)).toBe(false);
});

test("two checkpoint calls in one turn log two entries", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "build it", turnId: "t1" });
  await checkpoint($, PART);
  await checkpoint($, { title: "Handlers", summary: "- added handlers.ts", status: "done" });
  await until(clock, () => w.files.get(PROGRESS)?.includes("Handlers") ?? false);

  const log = w.files.get(PROGRESS) ?? "";
  expect(log.indexOf("part · Repo")).toBeLessThan(log.indexOf("DONE · Handlers"));
  expect(log).toContain(OWN);
});

/** One main turn that calls Checkpoint and ends with `reason`. */
const checkpointTurn = async ($: Engine, turnId: string, input: Checkpoint = PART, reason = "answer") => {
  await $.turn.start({ text: "go", turnId });
  await checkpoint($, input);
  await $.turn.complete({ ...answer, turnId, reason, isAborted: reason === "aborted" } as never);
};

test("a part checkpoint clears the context and submits the continuation", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await checkpointTurn($, "t1");
  await until(clock, () => w.submits.length > 0);

  expect(w.compactions).toHaveLength(1);
  expect(w.compactions[0]).toContain("part · Repo");
  expect(w.calls.fork).toBe(0);
  expect(w.submits[0]?.startsWith("Continue with the next part: handlers")).toBe(true);
});

test("a done checkpoint clears without continuing", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await checkpointTurn($, "t1", { title: "Bot", summary: "- all built", status: "done" });
  await until(clock, () => w.toasts.length > 0);

  expect(w.compactions).toHaveLength(1);
  expect(w.submits).toEqual([]);
  expect(w.toasts[0]).toContain('"Bot" done, context cleared');
});

test("the last checkpoint call of a turn decides", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await checkpoint($, { title: "Bot", summary: "- all built", status: "done" });
  await $.turn.complete(answer);
  await until(clock, () => w.toasts.length > 0);
  await clock.advance(20);

  expect(w.compactions).toHaveLength(1);
  expect(w.submits).toEqual([]);
});

test("an aborted checkpoint turn keeps its entry but neither clears nor continues", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await checkpointTurn($, "t1", PART, "aborted");
  await until(clock, () => w.files.has(PROGRESS));
  await clock.advance(20);

  expect(w.files.get(PROGRESS)).toContain("part · Repo");
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
  expect(w.calls.fork).toBe(0);
});

test("the loop stops after 25 continuations in a row", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  for (let i = 1; i <= 26; i++) {
    await checkpointTurn($, `t${i}`);
    await until(clock, () => w.compactions.length === i);
    await clock.advance(5);
  }

  expect(w.submits).toHaveLength(25);
  expect(w.toasts.at(-1)).toContain("25 parts in a row");
});

test("a /clear while a continuation is pending submits nothing", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await $.turn.complete(answer);
  await $.session.end(end("clear"));
  w.s.sessionId = "s2";
  await clock.advance(50);

  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

/** A prompt as the engine raises it: `origin` and `turnId` are the engine's to stamp. */
const prompt = ($: Engine, text: string, kind: string, turnId?: string) =>
  $.prompt.submit({ text, origin: { kind }, wait: false, ...(turnId ? { turnId } : {}) } as never);

test("a prompt typed into the checkpoint turn stops the clear and the continuation", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await prompt($, "wait, use sqlite", "composer", "t1");
  await $.turn.complete(answer);
  await until(clock, () => w.files.has(PROGRESS));
  await clock.advance(20);

  expect(w.files.get(PROGRESS)).toContain("part · Repo");
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

test("a prompt from Remote Control after the checkpoint turn drops the continuation", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await $.turn.complete(answer);
  await prompt($, "stop there", "bridge");
  await $.turn.start({ text: "stop there", turnId: "t2" });
  await clock.advance(20);
  await $.turn.complete({ ...answer, turnId: "t2" });
  await clock.advance(20);

  expect(w.submits).toEqual([]);
});

test("a background notification turn delays the continuation until it ends", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await $.turn.complete(answer);
  await prompt($, "shell finished", "task-notification");
  await $.turn.start({ text: "shell finished", turnId: "t2" });
  await clock.advance(20);
  expect(w.submits).toEqual([]);

  await $.turn.complete({ ...answer, turnId: "t2" });
  await until(clock, () => w.submits.length > 0);
  await clock.advance(20);

  expect(w.compactions).toHaveLength(1);
  expect(w.submits).toHaveLength(1);
});

test("the person's prompts since the loop began are pinned, and a prompt resets the cap", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await prompt($, "Build the bot", "composer");
  for (let i = 1; i <= 25; i++) {
    await checkpointTurn($, `t${i}`);
    await until(clock, () => w.submits.length === i);
  }
  expect(w.compactions[0]).toContain("<original-request>\nBuild the bot\n</original-request>");

  await prompt($, "go on", "composer");
  await checkpointTurn($, "t26");
  await until(clock, () => w.submits.length === 26);

  expect(w.submits).toHaveLength(26);
  const last = w.compactions.at(-1) ?? "";
  expect(last).toContain("<original-request>\nBuild the bot\n");
  expect(last).toContain("go on\n</original-request>");
});

test("a done checkpoint ends the pinned request; the next prompt starts a new one", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await prompt($, "Build the bot", "composer");
  await checkpointTurn($, "t1", { title: "Bot", summary: "- built", status: "done" });
  await until(clock, () => w.compactions.length === 1);
  await prompt($, "Add a /stats command", "composer");
  await checkpointTurn($, "t2");
  await until(clock, () => w.compactions.length === 2);

  expect(w.compactions[1]).toContain("<original-request>\nAdd a /stats command\n</original-request>");
  expect(w.compactions[1]).not.toContain("Build the bot");
});

test("a new session pins nothing from the old one", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await prompt($, "Build the bot", "composer");
  await $.session.end(end("clear"));
  w.s.sessionId = "s2";
  await checkpointTurn($, "t1");
  await until(clock, () => w.compactions.length === 1);

  expect(w.compactions[0]).not.toContain("<original-request>");
});

test("a prompt typed into the checkpoint turn makes no fork call and no clear", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: x\n- y" });

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await prompt($, "ok, stop there", "composer", "t1");
  await $.turn.complete(answer);
  await until(clock, () => w.files.has(PROGRESS));
  await clock.advance(20);

  expect(w.calls.fork).toBe(0);
  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

test("a checkpoint call after the person typed into the turn does not restart the loop", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await prompt($, "use sqlite instead", "composer", "t1");
  await checkpoint($, { ...PART, title: "Switched to sqlite" });
  await $.turn.complete(answer);
  await until(clock, () => w.files.get(PROGRESS)?.includes("sqlite") ?? false);
  await clock.advance(20);

  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

test("a fork DONE on a background turn leaves the clear to the waiting checkpoint", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { fork: "STATUS: DONE\nTITLE: bg\n- shell done" });

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await $.turn.complete(answer);
  await $.turn.start({ text: "shell finished", turnId: "t2" });
  await $.turn.complete({ ...answer, turnId: "t2" });
  await until(clock, () => w.submits.length > 0);
  await clock.advance(20);

  expect(w.files.get(PROGRESS)).toContain("DONE · bg");
  expect(w.compactions).toHaveLength(1);
  expect(w.submits).toHaveLength(1);
  expect(w.toasts.join("\n")).not.toContain("done, context cleared");
});

test("Esc on a background turn stops the waiting checkpoint", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await checkpoint($, PART);
  await $.turn.complete(answer);
  await $.turn.start({ text: "shell finished", turnId: "t2" });
  await $.turn.complete({ ...answer, turnId: "t2", reason: "aborted", isAborted: true });
  await clock.advance(50);

  expect(w.compactions).toEqual([]);
  expect(w.submits).toEqual([]);
});

const work = async ($: Engine, n: number, agentId?: string) => {
  const contexts: (readonly string[] | undefined)[] = [];
  for (let i = 0; i < n; i++)
    contexts.push(
      (await $.tool.call({ tool: "Read", file_path: `f${i}.ts`, ...(agentId ? { agentId } : {}) } as never)).context,
    );
  return contexts;
};
const reminded = (c: (readonly string[] | undefined)[]) =>
  c.flatMap((x, i) => ((x ?? []).some((t) => t.includes("call Checkpoint")) ? [i + 1] : []));

test("every 8th tool call since the last checkpoint carries a reminder", async ($, on) => {
  world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  expect(reminded(await work($, 17))).toEqual([8, 16]);
});

/** Runs one model step that answers `answer` and asks for `tools`. */
const modelStep = async ($: Engine, answer: string, tools: string[] = ["Bash"], agentId?: string) => {
  step.answer = answer;
  step.tools = tools.map((name, i) => ({ id: `u${i}`, name, input: {} }));
  const s = $.turn.step({
    turnId: "t1",
    index: 0,
    model: "sonnet",
    messageCount: 1,
    ...(agentId ? { agentId } : {}),
  } as never) as unknown as AsyncGenerator<unknown>;
  for await (const _ of s);
};

test("a step that says something is done and keeps working gets a reminder on its next tool result", async ($, on) => {
  const w = world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await modelStep($, "Scaffolding done (deps, config, logger). Next: DB layer and migrations.");
  expect(reminded(await work($, 3))).toEqual([1]);
});

test("the done reminder restarts the count", async ($, on) => {
  world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await work($, 5);
  await modelStep($, "Core compiles, continuing with transcripts.");
  expect(reminded(await work($, 9))).toEqual([1, 9]);
});

test("no done reminder for plain steps, a step that checkpoints, a final answer, or a subagent", async ($, on) => {
  world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await modelStep($, "Let me read the config module.");
  await modelStep($, "Scaffolding done.", ["Checkpoint"]);
  await modelStep($, "All done.", []);
  await modelStep($, "Search done.", ["Read"], "agent-1");
  expect(reminded(await work($, 3))).toEqual([]);
});

test("a checkpoint starts the count again", async ($, on) => {
  world(on);

  await $.turn.start({ text: "go", turnId: "t1" });
  await work($, 6);
  await checkpoint($, PART);
  expect(reminded(await work($, 8))).toEqual([8]);
});

test("no reminder for subagents, while off, or in a -p run", async ($, on) => {
  world(on);

  expect(reminded(await work($, 8, "agent-1"))).toEqual([]);
  await slash($, "off");
  expect(reminded(await work($, 8))).toEqual([]);
  await slash($, "on");
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: false });
  await modelStep($, "Scaffolding done.");
  expect(reminded(await work($, 8))).toEqual([]);
});

// ---- subagents

test("a subagent's turn goes to its own log, not PROGRESS.md", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { agents: [agent("running")] });

  await $.turn.complete({ ...answer, agentId: "agent-1" });
  await until(clock, () => w.files.has(AGENT_LOG));

  expect(w.files.get(AGENT_LOG)).toContain("- changed: src/a.ts");
  expect(w.files.has(PROGRESS)).toBe(false);
  expect(w.reads[0]).toMatchObject({ agentId: "agent-1", last: 4096 });
});

test("a resumed subagent logs only what its new run did, from a stored anchor", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { agents: [agent("running", "agent-r")] });
  const log = `${BC}/agents/${SID}--agent-r.md`;

  await $.turn.complete({ ...answer, agentId: "agent-r" });
  await until(clock, () => w.files.has(log));
  await clock.advance(5); // the anchor is stored after the write

  await $.turn.complete({ ...answer, agentId: "agent-r", turnId: "t2" });
  await until(clock, () => w.files.get(log)?.includes("resumed") ?? false);

  const second = (w.files.get(log) ?? "").split("(resumed)")[1] ?? "";
  expect(second).toContain("new.ts");
  expect(second).not.toContain("old.ts");
  expect(w.reads[1]).toMatchObject({ agentId: "agent-r", after: "r1" });
});

test("a subagent whose transcript is denied is still logged from its report", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { agents: [agent("running", "agent-d")] });
  const log = `${BC}/agents/${SID}--agent-d.md`;

  await $.turn.complete({ ...answer, agentId: "agent-d", answer: "did it" });
  await until(clock, () => w.files.has(log));

  expect(w.files.get(log)).toContain("- report: did it");
});

test("an agent no list names (a workflow's, an engine fork) is not logged", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on);

  await $.turn.complete({ ...answer, agentId: "agent-1" });
  await clock.advance(20);

  // the lookup ran and found nothing, so nothing was read or written
  expect(w.calls.list).toBe(1);
  expect(w.reads).toEqual([]);
  expect(w.files.size).toBe(0);
  expect(w.toasts).toEqual([]);
});

test("the next main turn merges finished subagent logs into PROGRESS.md, oldest first", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, {
    fork: "STATUS: CONTINUE\nTITLE: Main\n- main step",
    agents: [agent("completed"), agent("completed", "agent-2")],
  });
  w.put(`${BC}/agents/${SID}--agent-2.md`, "## first agent\n");
  w.put(AGENT_LOG, "## second agent\n");
  w.put(`${BC}/agents/other--agent-9.md`, "## another session's agent\n");

  await $.turn.complete(answer);
  await until(clock, () => w.files.get(PROGRESS)?.includes("Main") ?? false);

  const progress = w.files.get(PROGRESS) ?? "";
  expect(progress.indexOf("first agent")).toBeLessThan(progress.indexOf("second agent"));
  expect(progress.indexOf("second agent")).toBeLessThan(progress.indexOf("Main"));
  expect(progress).not.toContain("another session");
  // emptied, not deleted: no process runs for a merge
  expect(w.files.get(AGENT_LOG)).toBe("");
  expect(w.runs).toEqual([]);
});

test("a running subagent's log stays apart until the session ends", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { agents: [agent("running")] });
  w.put(AGENT_LOG, "## subagent entry\n");

  await $.turn.complete(answer);
  await until(clock, () => w.files.has(PROGRESS));
  expect(w.files.get(PROGRESS)).not.toContain("subagent entry");

  await $.session.end(end("clear"));
  expect(w.files.get(archived(w.files)[0] ?? "")).toContain("subagent entry");
});

// ---- session end and housekeeping

test("/clear moves PROGRESS.md to a timestamped archive", async ($, on) => {
  const w = world(on, { run: "ok" });
  w.put(PROGRESS, `${OWN}\n## entry\n`);

  await $.session.end(end("clear"));

  expect(w.runs[0]?.[0]).toBe("mv");
  expect(w.files.has(PROGRESS)).toBe(false);
  expect(w.files.get(archived(w.files)[0] ?? "")).toContain("## entry");
});

test("on Windows the archive moves through cmd", async ($, on) => {
  const w = world(on, { run: "ok", platform: "windows" });
  w.put(PROGRESS, `${OWN}\n## entry\n`);

  await $.session.end(end("prompt_input_exit"));

  expect(w.runs[0]?.slice(0, 5)).toEqual(["cmd", "/d", "/c", "move", "/Y"]);
  expect(archived(w.files)).toHaveLength(1);
});

for (const run of ["fail", "reject"] as const) {
  test(`a move that ${run}s falls back to copy and empty`, async ($, on) => {
    const w = world(on, { run });
    w.put(PROGRESS, `${OWN}\n## entry\n`);
    await $.session.end(end("clear"));
    expect(w.files.get(PROGRESS)).toBe("");
    expect(w.files.get(archived(w.files)[0] ?? "")).toContain("## entry");
  });
}

test("a blank PROGRESS.md is not archived", async ($, on) => {
  const w = world(on);
  w.put(PROGRESS, "");

  await $.session.end(end("clear"));

  expect(w.runs).toEqual([]);
  expect(archived(w.files)).toEqual([]);
});

test("archives made in the same second do not overwrite each other", async ($, on) => {
  const w = world(on);
  w.put(PROGRESS, `${OWN}\n## one\n`);
  await $.session.end(end("clear"));
  w.put(PROGRESS, `${OWN}\n## two\n`);
  await $.session.end(end("clear"));

  const texts = archived(w.files).map((p) => w.files.get(p));
  expect(texts).toHaveLength(2);
});

test("a resume leaves PROGRESS.md where it is", async ($, on) => {
  const w = world(on);
  w.put(PROGRESS, `${OWN}\n## entry\n`);

  await $.session.end(end("resume"));

  expect(w.runs).toEqual([]);
  expect(w.files.get(PROGRESS)).toContain("## entry");
});

test("session start deletes emptied agent logs and archives beyond the newest 20", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, { run: "ok" });
  w.put(`${BC}/agents/${SID}--done.md`, "");
  w.put(`${BC}/agents/${SID}--live.md`, "## live\n");
  for (let i = 0; i < 22; i++) w.put(`${BC}/PROGRESS.20260101-0000${String(i).padStart(2, "0")}.md`, `## ${i}\n`);

  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true });
  await until(clock, () => w.runs.length > 0);

  expect(w.files.has(`${BC}/agents/${SID}--done.md`)).toBe(false);
  expect(w.files.has(`${BC}/agents/${SID}--live.md`)).toBe(true);
  expect(archived(w.files)).toHaveLength(20);
  // the two oldest went
  expect(w.files.has(`${BC}/PROGRESS.20260101-000000.md`)).toBe(false);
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

  expect(await slash($, "status")).toBe("breadcrumbs is on here (default)");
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
