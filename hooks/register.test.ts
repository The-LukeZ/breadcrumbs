import { expect, mock, test } from "claude-code/testing";
import type { On } from "claude-code";
import type { Engine } from "claude-code/testing";
import { normRoot } from "./register";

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
