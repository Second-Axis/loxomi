// The agents and skills a person already has in Claude Code and Codex, for this project and for themselves (task 981).
// Only names, descriptions, instructions and a skill's text files are read. Tools, models, permissions, hooks, MCP servers
// and other settings of such a file stay behind, and the screen names them.
import { BRING_LIMITS, type SkillFile } from "@secondaxis/core";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";

export type Existing = {
  kind: "agent" | "skill" | "instructions"; id: string; name: string; description: string; text: string; files: SkillFile[];
  /** Skills an agent file names. */
  uses: string[];
  tool: "Claude Code" | "Codex"; where: "this project" | "all projects";
  /** Settings of the file that don't come along, in its own words, and files that are left out. */
  left: string[]; leftFiles: string[];
};
export type Homes = { claude: string; codex: string; agents: string };

const MOST = 200, FILE = BRING_LIMITS.fileText;
export const slugOf = (text: string) => text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "agent";
export const titleOf = (id: string) => { const t = id.replace(/[-_]+/g, " ").trim(); return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, BRING_LIMITS.name); };

function read(file: string): string | undefined {
  try {
    if (!statSync(file).isFile() || statSync(file).size > FILE) return;
    const bytes = readFileSync(file);
    return bytes.includes(0) ? undefined : bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  } catch { return; }
}
const folder = (path: string) => { try { return readdirSync(path).filter((n) => !n.startsWith(".")).sort().slice(0, MOST); } catch { return []; } };

/** The settings between the --- lines, and the text under them. People write descriptions that aren't valid YAML, so a
 *  file YAML can't read is read line by line, as Claude Code does. */
export function frontmatter(md: string): { fields: Record<string, unknown>; body: string } {
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(md);
  if (!m) return { fields: {}, body: md.trim() };
  const body = md.slice(m[0].length).trim();
  try {
    const parsed = Bun.YAML.parse(m[1]!) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { fields: parsed as Record<string, unknown>, body };
  } catch { /* line by line */ }
  const fields: Record<string, unknown> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, "");
  }
  return { fields, body };
}
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const names = (value: unknown) => (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []).map((v) => slugOf(String(v))).filter(Boolean);

function claudeAgents(dir: string, where: Existing["where"], depth = 0): Existing[] {
  return folder(dir).flatMap((name): Existing[] => {
    const path = join(dir, name);
    if (!name.endsWith(".md")) return depth < 3 && isFolder(path) ? claudeAgents(path, where, depth + 1) : [];
    const md = read(path);
    if (!md) return [];
    const { fields, body } = frontmatter(md), called = text(fields.name) || basename(name, ".md");
    if (!body) return [];
    return [{ kind: "agent", id: slugOf(called), name: titleOf(called), description: text(fields.description), text: body, files: [], uses: names(fields.skills),
      tool: "Claude Code", where, left: Object.keys(fields).filter((k) => !["name", "description", "skills"].includes(k)), leftFiles: [] }];
  });
}
function codexAgents(dir: string, where: Existing["where"]): Existing[] {
  return folder(dir).filter((n) => n.endsWith(".toml")).flatMap((name): Existing[] => {
    let fields: Record<string, unknown>;
    try { fields = Bun.TOML.parse(read(join(dir, name)) ?? "") as Record<string, unknown>; } catch { return []; }
    const body = text(fields.developer_instructions), called = text(fields.name) || basename(name, ".toml");
    return body ? [{ kind: "agent", id: slugOf(called), name: titleOf(called), description: text(fields.description), text: body, files: [], uses: [],
      tool: "Codex", where, left: Object.keys(fields).filter((k) => !["name", "description", "developer_instructions"].includes(k)), leftFiles: [] }] : [];
  });
}
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** A skill's text files. What isn't text, is hidden or too long, or lies outside the skill's folder stays behind. */
function filesOf(root: string) {
  const files: SkillFile[] = [], left: string[] = [];
  const at = (() => { try { return realpathSync(root); } catch { return root; } })();
  let room = BRING_LIMITS.bytes / 2;
  const walk = (dir: string, depth: number) => {
    for (const name of folder(dir)) {
      const path = join(dir, name), short = relative(root, path).split(sep).join("/");
      if (short.toLowerCase() === "skill.md" || name === "node_modules" || name === "__pycache__") continue;
      let real: string;
      try { real = realpathSync(path); } catch { continue; }
      if (real !== at && !real.startsWith(at + sep)) { left.push(short); continue; }
      if (isFolder(path)) { if (depth < 5) walk(path, depth + 1); else left.push(short); continue; }
      const body = read(path);
      if (body === undefined || body.length > room || files.length >= BRING_LIMITS.files || !/^[A-Za-z0-9_][\w.-]*(?:\/[A-Za-z0-9_][\w.-]*){0,5}$/.test(short)) { left.push(short); continue; }
      room -= body.length;
      files.push({ path: short, text: body });
    }
  };
  walk(root, 0);
  return { files, left };
}
function skills(dir: string, tool: Existing["tool"], where: Existing["where"]): Existing[] {
  return folder(dir).flatMap((name): Existing[] => {
    const root = join(dir, name), md = read(join(root, "SKILL.md"));
    if (!md) return [];
    const { fields, body } = frontmatter(md), called = text(fields.name) || name, { files, left } = filesOf(root);
    if (!body) return [];
    return [{ kind: "skill", id: slugOf(called), name: titleOf(called), description: text(fields.description) || text(fields.when_to_use), text: body, files, uses: [], tool, where,
      left: Object.keys(fields).filter((k) => !["name", "description", "when_to_use"].includes(k)), leftFiles: left }];
  });
}
/** The rules a person keeps for Codex in all projects. A project's own AGENTS.md is in the repository, so the team has it. */
function codexInstructions(home: string): Existing[] {
  const file = ["AGENTS.override.md", "AGENTS.md"].map((n) => join(home, n)).find((f) => read(f)?.trim());
  return file ? [{ kind: "instructions", id: "codex-instructions", name: "Codex instructions", description: "The instructions you keep for Codex in all projects.",
    text: read(file)!.trim(), files: [], uses: [], tool: "Codex", where: "all projects", left: [], leftFiles: [] }] : [];
}

/** What a person has, the project's own first. Two of one name: the first counts, as in Claude Code. */
export function existingAgents(checkout: string, homes: Homes): Existing[] {
  const mine = "all projects", here = "this project";
  const all = [
    ...claudeAgents(join(checkout, ".claude/agents"), here), ...codexAgents(join(checkout, ".codex/agents"), here),
    ...claudeAgents(join(homes.claude, "agents"), mine), ...codexAgents(join(homes.codex, "agents"), mine),
    ...skills(join(checkout, ".claude/skills"), "Claude Code", here), ...skills(join(checkout, ".agents/skills"), "Codex", here), ...skills(join(checkout, ".codex/skills"), "Codex", here),
    ...skills(join(homes.claude, "skills"), "Claude Code", mine), ...skills(join(homes.codex, "skills"), "Codex", mine), ...skills(homes.agents, "Codex", mine),
    ...codexInstructions(homes.codex),
  ];
  const seen = new Set<string>();
  return all.filter((e) => { const key = (e.kind === "skill" ? "skill " : "agent ") + e.id; return !seen.has(key) && !!seen.add(key); });
}
export const homesOf = (env: Record<string, string | undefined>, home: string): Homes => ({
  claude: env.CLAUDE_CONFIG_DIR || join(home, ".claude"), codex: env.CODEX_HOME || join(home, ".codex"), agents: join(home, ".agents/skills"),
});
