// Skills: agent-skills-standard SKILL.md files with progressive disclosure —
// only name + description ride in the system prompt; the full body is
// fetched on demand through the pure `skill` tool (pure, so reading a skill
// never leases a workspace, and skill directories outside the workspace root
// are reachable without weakening path confinement).

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolDef } from "./tools";

export interface SkillDef {
  name: string;
  description: string;
  path: string; // directory containing SKILL.md
  /** `command: true` in frontmatter — the user may invoke it as /<name>. */
  command: boolean;
}

/** Minimal frontmatter parse: `name:`, `description:`, `command:` between --- fences. */
export function parseFrontmatter(md: string): { name?: string; description?: string; command?: boolean } {
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out: { name?: string; description?: string; command?: boolean } = {};
  for (const line of m[1]!.split("\n")) {
    const kv = line.match(/^(name|description|command):\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1] as "name" | "description" | "command";
    const value = kv[2]!.trim().replace(/^["']|["']$/g, "");
    if (key === "command") out.command = value === "true" || value === "yes";
    else out[key] = value;
  }
  return out;
}

/** Scan directories for `<skill>/SKILL.md`. Unreadable dirs are skipped. */
export async function loadSkills(dirs: string[]): Promise<SkillDef[]> {
  const skills: SkillDef[] = [];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const skillDir = join(dir, entry);
      try {
        const md = await readFile(join(skillDir, "SKILL.md"), "utf8");
        const fm = parseFrontmatter(md);
        skills.push({
          name: fm.name ?? entry,
          description: fm.description ?? md.split("\n").find((l) => l.trim() && !l.startsWith("---")) ?? "",
          path: skillDir,
          command: fm.command === true,
        });
      } catch {
        // not a skill dir
      }
    }
  }
  // Later dirs win on name collision (project overrides global).
  const byName = new Map<string, SkillDef>();
  for (const s of skills) byName.set(s.name, s);
  return [...byName.values()];
}

/** Where skills are read from and written to, for the system prompt. */
export interface SkillPaths {
  /** Personal skills, available in every workspace. */
  global: string;
  /** Skills committed alongside a project; these win on name collision. */
  project: string;
}

/**
 * The progressive-disclosure block for the system prompt.
 *
 * This is emitted even when no skills exist yet: without it the model has no
 * idea skills are a thing or where they live, so asking it to "write a skill"
 * produced a file dropped in whatever directory it guessed. Naming the paths
 * and the tool that writes them is the fix.
 */
export function skillsBlock(skills: SkillDef[], paths?: SkillPaths): string {
  const lines = skills.map((s) => `- ${s.name}: ${s.description}`);
  const catalogue =
    skills.length > 0
      ? `Invoke the skill tool with a skill's name to load its full instructions before using it.\n${lines.join("\n")}`
      : "No skills are installed yet.";
  if (!paths) {
    return skills.length === 0 ? "" : `<available-skills>\n${catalogue}\n</available-skills>`;
  }
  return [
    "<available-skills>",
    catalogue,
    "",
    "A skill is a directory containing a SKILL.md whose frontmatter carries `name` and `description`.",
    `Personal skills live in ${paths.global}/<skill-name>/SKILL.md and load in every workspace.`,
    `Project skills live in ${paths.project}/<skill-name>/SKILL.md and are committed with the repo; they override personal skills of the same name.`,
    "To author or update one, use the skill_save tool — it writes to those directories. Do NOT create skill files anywhere else (the write tool cannot reach them, and bash would put them in the wrong place).",
    "</available-skills>",
  ].join("\n");
}

/**
 * Tell the agent where it may put throwaway files.
 *
 * Without this the agent scatters scratch files across the workspace root,
 * which is actively harmful in a parallel stream: the merge does `git add -A`
 * and commits whatever is lying around.
 */
export function scratchpadBlock(dir?: string): string {
  if (!dir) return [
    "<scratchpad>",
    'For drafts and checks, use mktemp -d inside bash. The shell sets a private writable "$TMPDIR".',
    "Create and use temporary files in the same command. Each command gets a fresh directory.",
    "Keep scratch files out of the workspace and worktrees.",
    "</scratchpad>",
  ].join("\n");
  return [
    "<scratchpad>",
    `Temporary files — notes, drafts, intermediate output, anything not part of the deliverable — belong in ${dir}.`,
    "It is outside the workspace, so nothing there is committed or merged. Use bash to write it.",
    "Never leave scratch files in the workspace itself.",
    "</scratchpad>",
  ].join("\n");
}

/** A skill name that is safe to use as a single directory component. */
function safeSkillName(name: string): string {
  const clean = String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (clean.length === 0 || clean === "." || clean === "..") {
    throw new Error(`invalid skill name: ${JSON.stringify(name)}`);
  }
  return clean;
}

/**
 * `skill_save`: author a skill into one of the skill directories.
 *
 * The workspace tools are confined to the workspace root, so without this the
 * agent has no sanctioned way to write a personal skill and falls back to
 * bash — which lands the file wherever it happens to be. Pure, so writing a
 * skill never leases a workspace.
 */
export function skillSaveTool(paths: SkillPaths): ToolDef {
  return {
    spec: {
      name: "skill_save",
      description:
        "Create or overwrite a skill. scope 'global' installs it for every workspace; 'project' commits it with this repo. body is the full SKILL.md including its --- frontmatter.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          body: { type: "string" },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["name", "body"],
      },
    },
    grounded: false,
    intentExempt: true,
    capability: () => null,
    run: async (input) => {
      const { name, body, scope } = input as { name: string; body: string; scope?: string };
      const skillName = safeSkillName(name);
      const root = scope === "project" ? paths.project : paths.global;
      const text = String(body ?? "");
      const fm = parseFrontmatter(text);
      if (!fm.name || !fm.description) {
        return "error: SKILL.md needs --- frontmatter with both `name:` and `description:` — the description is what the model sees when deciding to load the skill.";
      }
      const dir = join(root, skillName);
      await mkdir(dir, { recursive: true });
      const path = join(dir, "SKILL.md");
      await writeFile(path, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      return `saved skill '${fm.name}' to ${path} (loads on the next session)`;
    },
  };
}

/** Read a skill's full body — used when the user invokes it as a command. */
export async function readSkillBody(skill: SkillDef): Promise<string> {
  return readFile(join(skill.path, "SKILL.md"), "utf8");
}

/** The pure `skill` tool: returns the full SKILL.md body on demand. */
/** `project`: the skills that work gets which someone other than the owner started. The rest are the owner's own. */
export function skillTool(all: SkillDef[], project = all): ToolDef {
  return {
    spec: {
      name: "skill",
      description: "Load the full instructions of an available skill by name.",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
    grounded: false,
    intentExempt: true,
    capability: () => null,
    run: async (input, ctx) => {
      const { name } = input as { name: string };
      const skills = ctx?.othersWork ? project : all;
      const skill = skills.find((s) => s.name === name);
      if (!skill) {
        return `unknown skill '${name}'. Available: ${skills.map((s) => s.name).join(", ") || "(none)"}`;
      }
      const body = await readFile(join(skill.path, "SKILL.md"), "utf8");
      return `Skill '${skill.name}' (files in ${skill.path}):\n\n${body}`;
    },
  };
}
