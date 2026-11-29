import { expect, mock, test } from "claude-code/testing";
import type { On } from "claude-code";
import type { Engine } from "claude-code/testing";
import { parseReply } from "./register";

const ROOT = "/repo";
const PROGRESS = `${ROOT}/.claude/breadcrumbs/PROGRESS.md`;
const IGNORE = `${ROOT}/.claude/breadcrumbs/.gitignore`;
/** The engine hands hooks absolute, platform-shaped paths: C:\repo\... on Windows. */
const norm = (p: string) => p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");

const USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

/** The engine beneath the plugin: files in memory, a scripted fork, recorded toasts and moves. */
const world = (on: On, forkReply: string, store: Record<string, unknown> = {}) => {
  mock.store(on, store);
  const files = new Map<string, string>();
  const toasts: string[] = [];
  const runs: (readonly string[])[] = [];
  const compactions: (string | undefined)[] = [];
  let toasted: () => void = () => {};
  const nextToast = () => new Promise<void>((resolve) => (toasted = resolve));

  on("session.root", () => ({ value: ROOT }));
  on("session.info", () => ({ value: { transcriptPath: "/t.jsonl", platform: "linux" } }) as never);
  on("fs.exists", (_, e) => ({ value: files.has(norm(e.path)) }));
  on("fs.read", (_, e) => {
    const text = files.get(norm(e.path));
    if (text === undefined) throw new Error(`ENOENT ${e.path}`);
    return { value: text };
  });
  on("fs.write", (_, e) => {
    files.set(norm(e.path), e.text);
    return { value: undefined };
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

test("a subagent's turn is not logged", async ($, on) => {
  const clock = mock.clock(on);
  const w = world(on, "STATUS: DONE\nTITLE: x\n- y");

  await $.turn.complete({ ...answer, agentId: "agent-1" });
  await clock.advance(10);

  expect(w.files.size).toBe(0);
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
