import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryRuntime, Ledger, loadFactory } from "@secondaxis/core";
import { factoryCommand } from "../src/factoryInit";
import { Roles } from "../src/roles";
import { resetAgents } from "../src/agentReset";
import { workspaceId } from "../src/agentStore";
import { switchable } from "../src/models";

// A team with several leads, for what a larger roster needs.
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
const dirs: string[] = [];
const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-init-"));
  dirs.push(dir);
  return join(dir, "instance");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const skip = async (): Promise<string> => {
  throw new Error("Unexpected question");
};
const silent = () => {};

test("bare init selects this workspace, survives repeated init and supports reset followed by init", async () => {
  const root = directory();
  const cwd = join(root, "project");
  const setup = (args: string[]) => factoryCommand(args, skip, silent, { root, cwd });
  await setup(["init", "--defaults"]);
  const file = join(root, "agents", workspaceId(cwd), "factory");
  const first = loadFactory(file);
  await setup(["init"]);
  expect(loadFactory(file).id).toBe(first.id);
  const ledger = new Ledger(join(root, "sessions.db"));
  const roles = new Roles(ledger, cwd, root);
  try {
    // The team starts with nobody who owns a part of the project. The setup agent decides that later.
    expect([...roles.sessions.keys()]).toEqual(["orchestrator", "setup"]);
    const setupAgent = roles.forSession(roles.sessions.get("setup")!)!;
    expect(setupAgent.model).toBe("claude-opus-5-6");
    expect(setupAgent.effort).toEqual({ shared: "max" });
    expect(setupAgent.instructions()).toContain("past_sessions");
    expect(setupAgent.tools.map(t => t.spec.name)).toContain("factory_spawn");
  } finally {
    roles.stop();
    ledger.close();
  }
  const backup = resetAgents(root, cwd)!;
  expect(loadFactory(join(backup.backup, "agents", "factory")).id).toBe(first.id);
  await setup(["init","--model","setup=astra-6.3"]);
  const second = loadFactory(file);
  expect(second.id).not.toBe(first.id);
  expect(second.agents.get("setup")!.model).toBe("gpt-6.3-astra");
});

test("init prints the models it writes, not the template's", async () => {
  const run = async (args: string[], answer: (q: string) => Promise<string> = skip) => {
    const root = directory(), cwd = join(root, "project"), lines: string[] = [];
    await factoryCommand(args, answer, (line) => lines.push(line), { root, cwd });
    const team = loadFactory(join(root, "agents", workspaceId(cwd), "factory"));
    const written = [...[...team.agents.values()].map((a) => a.id + "=" + a.model), "workers=" + team.defaultModel];
    const printed = lines.filter((l) => / · /.test(l)).map((l) => (/\((\w+)\)/.exec(l)?.[1] ?? "workers") + "=" + l.split(" · ").at(-1));
    return { written, printed, lines };
  };
  const all = await run(["init", "--all", "claude-opus-5-6"]);
  expect(all.written).toEqual(["orchestrator=claude-opus-5-6", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  expect(all.printed).toEqual(all.written);
  expect(all.lines.join("\n")).not.toContain("Astra");
  const one = await run(["init", "--model", "setup=astra-6.3", "--workers", "opus"]);
  expect(one.printed).toEqual(["orchestrator=gpt-6.3-astra", "setup=gpt-6.3-astra", "workers=claude-opus-5-6"]);
  expect(one.printed).toEqual(one.written);
  expect((await run(["init", "--defaults"])).printed).toEqual(["orchestrator=gpt-6.3-astra", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  // Asked interactively, the recommended models come once, before the question.
  const kept = await run(["init"], async () => "yes");
  expect(kept.printed).toEqual(kept.written);
  // Changed interactively, the final choice comes after.
  const changed = await run(["init"], async (q: string) => q.startsWith("Keep") ? "no" : "opus");
  expect(changed.written).toEqual(["orchestrator=claude-opus-5-6", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  // The older model takes its full name, and keeps it.
  expect((await run(["init", "--all", "claude-opus-5-5"])).written).toEqual(["orchestrator=claude-opus-5-5", "setup=claude-opus-5-5", "workers=claude-opus-5-5"]);
  expect(changed.printed.slice(-3)).toEqual(changed.written);
});

test("recommended models apply to the orchestrator, all reports and newly created workers", async () => {
  const dir = directory();
  await factoryCommand(["init", dir, "--defaults"], skip, silent);
  const r = new FactoryRuntime(loadFactory(dir), ":memory:");
  try {
    expect(
      r
        .directory()
        .filter((a) => a.model === "gpt-6.3-astra")
        .map((a) => a.id),
    ).toEqual(["orchestrator"]);
    expect(r.directory().filter((a) => a.model === "claude-opus-5-6")).toHaveLength(1);
    for (const member of r.directory()) {
      const worker = r.spawn(member.id, "child-" + member.id, "Child", "Help with tests");
      expect(worker.model).toBe("claude-opus-5-6");
    }
    expect(r.definition.agents.get("child-orchestrator")!.role).toBe("engineer");
  } finally {
    r.close();
  }
  await expect(factoryCommand(["init", dir, "--defaults"], skip, silent)).rejects.toThrow("exists");
});

test("interactive choice can keep recommendations or change a named lead and future workers separately", async () => {
  const src = directory();
  const dest = directory();
  await factoryCommand(["init", src, "--template", LEAD_TEAM], async () => "yes", silent);
  writeFileSync(join(src, "private.db"), "leave this behind");
  await factoryCommand(
    ["init", dest, "--template", src],
    async (label, fallback) => {
      if (label.startsWith("Keep")) return "no";
      if (label === "frontend-lead") return "astra-6.3";
      if (label === "New workers") return "sol-6.2";
      return fallback!;
    },
    silent,
  );
  const factory = loadFactory(dest);
  expect(factory.agents.get("frontend-lead")!.model).toBe("gpt-6.3-astra");
  expect(factory.agents.get("backend-lead")!.model).toBe("claude-opus-5-5");
  expect(factory.defaultModel).toBe("gpt-6.2-sol");
  expect(loadFactory(src).agents.get("frontend-lead")!.model).toBe("claude-opus-5-5");
  expect(existsSync(join(dest, "private.db"))).toBe(false);
  expect(factory.id).not.toEqual(loadFactory(src).id);
  const db = join(src, "mail.db");
  new FactoryRuntime(loadFactory(src), db).close();
  expect(() => new FactoryRuntime(factory, db)).toThrow("different factory");
});

test("unattended selection and inspect support model aliases and reject bad input before writing", async () => {
  const dir = directory();
  for (const invalid of ["missing=opus", "orchestrator=imaginary"]) {
    await expect(factoryCommand(["init", dir, "--model", invalid], skip, silent)).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);
  }
  await expect(factoryCommand(["init", dir, "--all", "opus", "--workers", "opus"], skip, silent)).rejects.toThrow("--all MODEL");
  await factoryCommand(["init", dir, "--template", LEAD_TEAM, "--model", "orchestrator=opus", "--workers", "astra-6.3"], skip, silent);
  const results: string[] = [];
  await factoryCommand(["inspect", dir], skip, (s) => results.push(s));
  expect(JSON.parse(results[0]!).workers).toBe("gpt-6.3-astra");
  expect(loadFactory(dir).agents.get("orchestrator")!.model).toBe("claude-opus-5-6");
  await factoryCommand(["inspect", dir, "frontend-lead"], skip, (s) => results.push(s));
  expect(results[1]).toContain("design-guide.md");
});

test("factory binding uses the LM model selector and preserves later owner choices", async () => {
  const dir = directory();
  await factoryCommand(["init", dir, "--defaults", "--template", LEAD_TEAM], skip, silent);
  const runtime = new FactoryRuntime(loadFactory(dir), ":memory:");
  const ledger = new Ledger(":memory:");
  const bind = (id: string, session: string) =>
    switchable(
      "owner",
      (choice) => ({
        id: choice.arg,
        run: async () => {
          throw new Error("No provider should run");
        },
      }),
      runtime.bind(id, session).model,
    );
  try {
    for (const [id, expected] of [
      ["orchestrator", "astra-6.3"],
      ["backend-lead", "claude-opus-5-5"],
    ] as const) {
      const session = ledger.createSession();
      const engine = bind(id, session);
      expect(ledger.branch(session).some((e) => e.kind === "ext.engine.preference")).toBe(false);
      expect(engine.sessionModel!(ledger, session)).toBe(expected);
      engine.sessionModel!(ledger, session, "auto");
      expect(bind(id, session).sessionModel!(ledger, session)).toBe("auto");
    }
  } finally {
    runtime.close();
  }
});
