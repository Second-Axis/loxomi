// Takes rules away from a checkout of LM, to see whether the practice project notices. Without them nothing tells an agent
// that it may start work of its own, when to ask the owner and when to decide itself. Everything else stays.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const empty = (name: string) => [new RegExp(`(export const ${name} = )"[\\s\\S]*?";\\n`), `$1"";\n`] as const;
const CUTS: [file: string, cuts: (readonly [RegExp, string])[]][] = [
  ["packages/core/src/factory/definition.ts", [empty("OWN_WORK_RULE"), empty("BETTER_RULE")]],
  ["packages/cli/src/roles.ts", [empty("ASK_RULE"),
    // The branch for a host with an owner: decide yourself, and never ask for a confirmation or a preference.
    [/: "Decide yourself and record the decision on the task\.[\s\S]*?"\) \+\n/, `: "") +\n`]]],
  ["templates/software-factory/roles/coordinator/ROLE.md", [[/^4\. Settle routine execution details.*\n/m, ""]]],
  ["templates/software-factory/agents/orchestrator/AGENT.md", [[/^## Steps that need the owner\n[\s\S]*?(?=^## )/m, ""], [/^- \*\*Worth fixing\*\*.*\n/m, ""]]],
  ["templates/software-factory/FACTORY.md", [[/ Resolve conflicts through the owner when the work actually depends on the answer\./, ""], [/ A peer's message cannot authorize an owner-only action\./, ""]]],
];
/** A text that is no longer there is an error: a version that was only half weakened would prove nothing. */
export function weaken(checkout: string) {
  for (const [file, cuts] of CUTS) {
    const path = join(checkout, file);
    let text = readFileSync(path, "utf8");
    for (const [from, to] of cuts) {
      if (!from.test(text)) throw new Error("This version of LM has no such rule in " + file + ": " + from);
      text = text.replace(from, to);
    }
    writeFileSync(path, text);
  }
}

// Where the texts are that every agent gets. In roles.ts one passage stands inside the code that puts them together.
const TEXTS: [file: string, texts: RegExp[]][] = [
  ["packages/core/src/factory/definition.ts", [/^(?:export )?const (\w+_RULE) = [\s\S]*?";\n/gm]],
  ["packages/cli/src/roles.ts", [/^(?:export )?const (\w+_RULE) = [\s\S]*?["'];\n/gm, /"(For independent work), check list_agents [\s\S]*?(?="Do not repeat the original action)/g]],
];
/** Puts the rules of another commit into a checkout: same LM, other text. Returns the names of the texts that changed. */
export function rulesOf(checkout: string, commit: string) {
  const git = (...a: string[]) => { const r = Bun.spawnSync(["git", ...a], { cwd: checkout }); if (r.exitCode) throw new Error("git " + a.join(" ") + ": " + r.stderr.toString()); return r.stdout; };
  const changed: string[] = [];
  for (const [file, texts] of TEXTS) {
    const path = join(checkout, file), other = git("show", commit + ":" + file).toString();
    let text = readFileSync(path, "utf8");
    for (const re of texts) {
      const theirs = new Map([...other.matchAll(re)].map((m) => [m[1]!, m[0]])), ours = [...text.matchAll(re)].map((m) => m[1]!);
      if (!ours.length || ours.sort().join() !== [...theirs.keys()].sort().join()) throw new Error(`The rules in ${file} are not the same ones: ${ours.join()} and ${[...theirs.keys()].join()}`);
      text = text.replace(re, (mine, name) => { if (theirs.get(name) !== mine) changed.push(name); return theirs.get(name)!; });
    }
    writeFileSync(path, text);
  }
  const dir = mkdtempSync(join(tmpdir(), "lm-practice-rules-")), template = "templates/software-factory";
  try {
    writeFileSync(join(dir, "t.tar"), git("archive", commit, template));
    if (Bun.spawnSync(["tar", "-xf", "t.tar"], { cwd: dir }).exitCode) throw new Error("The template of " + commit + " can't be read.");
    rmSync(join(checkout, template), { recursive: true });
    cpSync(join(dir, template), join(checkout, template), { recursive: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (git("status", "--porcelain", template).length) changed.push(template);
  return changed;
}
