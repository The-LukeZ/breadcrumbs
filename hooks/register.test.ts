import { expect, mock, test } from "claude-code/testing";
import type { On } from "claude-code";
import type { Engine } from "claude-code/testing";
import {
  callText,
  completedIn,
  lastTask,
  ledgerHas,
  ledgerPathIn,
  ledgerPlan,
  normRoot,
  taskDoneIn,
  workspaceScript,
} from "./register";

const ROOT = "/repo";
const SID = "s1";
/** The engine hands hooks absolute, platform-shaped paths: C:\repo\... on Windows. */
const norm = (p: string) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");

type World = {
  store?: Record<string, unknown>;
};

/** The engine beneath the plugin: files in memory, recorded calls. */
const world = (on: On, opts: World = {}) => {
  mock.store(on, opts.store ?? {});
  const files = new Map<string, string>();
  const compactions: (string | undefined)[] = [];

  on("session.root", () => ({ value: ROOT }));
  on("session.id", () => ({ value: SID }));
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
    return { messages: [{ role: "user", text: "core summary", toolUses: [] }] };
  });
  on("turn.start", (_, e) => ({ turnId: e.turnId }));
  on("turn.complete", (_, e) => ({ text: e.answer }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("command.register", () => ({ value: undefined }) as never);
  on("ui.status", () => ({ value: undefined }));
  on("ui.toast", () => ({ value: undefined }));
  // every other tool answers plainly
  on("tool.call", () => ({ result: "ok" }) as never);
  // the plugin's own continuations; a test's prompts pass through as typed
  const submits: string[] = [];
  on("prompt.submit", (_, e) => {
    if (e.origin.kind === "plugin") submits.push(e.text);
    return { text: e.text };
  });

  return { files, compactions, submits };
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

test("task-done gives its script and plan, quoted or not", async () => {
  expect(taskDoneIn("/s/executing-plans/scripts/task-done docs/plan.md 3 abc -- bun test")).toEqual({
    script: "/s/executing-plans/scripts/task-done",
    plan: "docs/plan.md",
  });
  expect(taskDoneIn('"/s/executing-plans/scripts/task-done" "docs/my plan.md" 3 abc -- x')?.plan).toBe(
    "docs/my plan.md",
  );
  expect(taskDoneIn("/s/executing-plans/scripts/task-done-x docs/plan.md 3")).toBeUndefined();
  expect(workspaceScript("C:\\s\\executing-plans\\scripts\\task-done")).toBe(
    "C:\\s\\subagent-driven-development/scripts/sdd-workspace",
  );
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

test("ledger paths and task-done calls are found in a tool call's raw text", async () => {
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
  const script = "C:\\s\\executing-plans\\scripts\\task-done";
  expect(taskDoneIn(call('/s/executing-plans/scripts/task-done "docs/plan.md" 3 abc -- x'))).toEqual({
    script: "/s/executing-plans/scripts/task-done",
    plan: "docs/plan.md",
  });
  expect(taskDoneIn(call('"/s/executing-plans/scripts/task-done" "docs/my plan.md" 3'))?.plan).toBe("docs/my plan.md");
  const found = taskDoneIn(call('& "' + script + '" docs\\plan.md 3 abc -- x'));
  expect(found).toEqual({ script, plan: "docs\\plan.md" });
  expect(workspaceScript(found?.script ?? "")).toBe("C:\\s\\subagent-driven-development/scripts/sdd-workspace");
});
