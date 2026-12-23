import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isEffortChoice, type EffortChoice } from "../agent/effort";
import { parseFrontmatter, type SkillDef } from "../agent/skills";

type Skill = SkillDef & { body: string };
// Match the reference at the start of the brief. A passing mention in
// unrelated research cannot turn it into a PR or workflow assignment.
export const workReferences = {
  "github-pr": /^(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/[1-9]\d*|pulls)|[\w.-]+\/[\w.-]+#[1-9]\d*|PR\s+#[1-9]\d*)(?=$|[\s:,?#])/i,
  "github-actions": /^(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions(?:[/?#]|\s|$)|[.]github\/workflows\/)/i,
};
type WorkReference = keyof typeof workReferences;
/** What a role does with work. "delegate" hands it out, "hands-on" does it. "watch" checks things on a
 *  schedule and reports problems. "staff" decides which standing agents the Factory has. Only hands-on
 *  workers are matched to dispatched jobs. */
const executions = ["delegate", "hands-on", "watch", "staff"] as const;
export type Execution = (typeof executions)[number];
type Role = { workReferences: WorkReference[]; execution: Execution; delegateOnly: boolean;
  /** How hard agents with this role think. Without it, the Factory's own default applies. */
  effort?: EffortChoice; instructions: string; purpose: string; skills: ReadonlyMap<string, Skill> };
export type AgentDefinition = {
  id: string;
  name: string;
  role: string;
  purpose: string;
  reportsTo: string | null;
  editsReports: boolean;
  /** Host-enforced grant: may inspect and set its reporting subtree's effort
   *  on owner-originated turns (agent.json permissions.manageEffort "reports";
   *  "none" or absent: no grant). */
  managesEffort: boolean;
  /** The owner's grant (permissions.webService "allow") to run factory_web without a per-call ask. Never inherited. */
  webService?: true;
  instructions: string;
  roleInstructions: string;
  skills: ReadonlyMap<string, Skill>;
  files: ReadonlyMap<string, string>;
  workerRole: string;
  model: string;
};
export interface FactoryDefinition {
  autonomousGit: boolean;
  localAws: boolean;
  id: string;
  shared: string;
  defaultModel: string;
  roles: ReadonlyMap<string, Role>;
  agents: ReadonlyMap<string, AgentDefinition>;
}

export function nonempty(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0"))
    throw new Error("Missing or invalid " + field);
  return value.trim();
}

export function slug(value: unknown) {
  const id = nonempty(value, "id");
  if (value !== id || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 64)
    throw new Error("Invalid id " + id);
  return id;
}

export function fields(value: unknown, allowed?: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  if (allowed)
    for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error("Unknown field " + key);
  return value as Record<string, unknown>;
}

function skillIds(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Expected a list of skills");
  const names = value.map(slug);
  if (new Set(names).size !== names.length) throw new Error("Duplicate skill");
  return names;
}

// Read a trusted, explicitly selected bundle once. Never resolve files relative
// to an agent's working directory or let project skill overrides change it.
export function loadFactory(root: string): FactoryDefinition {
  const base = realpathSync(root);
  function path(...parts: string[]) {
    let file = base;
    for (const part of parts) {
      file = join(file, part);
      if (lstatSync(file).isSymbolicLink()) throw new Error("Unexpected symbolic link " + file);
    }
    return file;
  }
  const read = (...parts: string[]) => nonempty(readFileSync(path(...parts), "utf8"), parts.join("/"));
  const config = fields(JSON.parse(read("factory.json")), [
    "version",
    "id",
    "sharedSkills",
    "git",
    "aws",
    "roles",
    "defaultModel",
  ]);
  const defaultModel = nonempty(config.defaultModel, "defaultModel");
  if (config.version !== 1) throw new Error("Unsupported factory version");
  if (config.aws !== undefined && config.aws !== "local-cli") throw new Error("Unknown AWS integration");
  if (config.git !== undefined && config.git !== "standard" && config.git !== "autonomous")
    throw new Error("Unknown factory Git policy");
  const id = slug(config.id);
  const shared = read("FACTORY.md");
  function loadSkill(name: string, ...prefix: string[]): Skill {
    const body = read(...prefix, "skills", name, "SKILL.md");
    const metadata = parseFrontmatter(body);
    if (metadata.name !== name || !metadata.description?.trim() || !body.replace(/^---\n[\s\S]*?\n---/, "").trim())
      throw new Error("Invalid skill " + name);
    return {
      name,
      path: path(...prefix, "skills", name),
      body,
      description: metadata.description,
      command: false,
    };
  }
  const skills = new Map<string, Skill>();
  function resolveSkills(ids: string[]) {
    const selected = new Map<string, Skill>();
    for (const name of ids) {
      if (!skills.has(name)) skills.set(name, loadSkill(name));
      selected.set(name, skills.get(name)!);
    }
    return selected;
  }

  const sharedSkills = skillIds(config.sharedSkills);
  const roles = new Map(
    Object.entries(fields(config.roles)).map(([key, raw]) => {
      const role = fields(raw, ["purpose", "skills", "execution", "workReferences", "effort"]);
      const execution = (role.execution ?? "hands-on") as Execution;
      if (!executions.includes(execution)) throw new Error("Unknown execution mode for " + key);
      if (role.effort !== undefined && !isEffortChoice(role.effort)) throw new Error("Unknown effort for " + key);
      const refs = role.workReferences === undefined ? [] : role.workReferences;
      if (!Array.isArray(refs) || refs.some(r => typeof r !== "string" || !Object.hasOwn(workReferences, r)))
        throw new Error("Unknown work reference for " + key);
      const instructions = read("roles", slug(key), "ROLE.md");
      const ids = [...sharedSkills, ...skillIds(role.skills)];
      return [
        key,
        { workReferences: refs as WorkReference[], execution, delegateOnly: execution === "delegate",
          ...(role.effort === undefined ? {} : { effort: role.effort as EffortChoice }), instructions, skills: resolveSkills(ids), purpose: nonempty(role.purpose, "purpose") },
      ] as const;
    }),
  );
  const agents = new Map<string, AgentDefinition>();
  for (const folder of readdirSync(path("agents")).sort()) {
    if (folder.startsWith(".")) continue;
    const agent = fields(JSON.parse(read("agents", slug(folder), "agent.json")), [
      "id",
      "name",
      "role",
      "reportsTo",
      "permissions",
      "skills",
      "model",
      "workerRole",
    ]);
    if (agent.id !== folder) throw new Error("Agent id must match directory " + folder);
    const role = slug(agent.role);
    const template = roles.get(role);
    if (!template) throw new Error("Unknown role " + role);
    const permissions = agent.permissions === undefined ? {} : fields(agent.permissions, ["editPrompts", "manageEffort", "webService"]);
    const grant = permissions.editPrompts;
    if (grant !== undefined && grant !== "direct-reports") throw new Error("Unknown prompt grant");
    const effortGrant = permissions.manageEffort;
    // "none" is the owner's explicit no-grant: it parses as no grant, and lm factory upgrade never replaces it.
    if (effortGrant !== undefined && effortGrant !== "reports" && effortGrant !== "none") throw new Error("Unknown effort grant");
    const webService = permissions.webService;
    if (webService !== undefined && webService !== "allow") throw new Error("Unknown web service grant");
    const workerRole = agent.workerRole === undefined ? role : slug(agent.workerRole);
    if (!roles.has(workerRole)) throw new Error("Unknown worker role " + workerRole);
    const assigned = new Map([...template.skills, ...resolveSkills(skillIds(agent.skills))]);
    const files = new Map<string, string>();
    const contents = readdirSync(path("agents", folder));
    const list = (dir: string) =>
      contents.includes(dir)
        ? readdirSync(path("agents", folder, dir))
            .filter((name) => !name.startsWith("."))
            .sort()
        : [];
    for (const name of list("skills")) {
      if (assigned.has(name)) throw new Error("Duplicate local skill " + name);
      assigned.set(name, loadSkill(slug(name), "agents", folder));
    }
    for (const name of list("files")) {
      if (/[\r\n]/.test(name)) throw new Error("Invalid reference name");
      files.set(name, read("agents", folder, "files", name));
    }
    agents.set(folder, {
      id: folder,
      name: nonempty(agent.name, "name"),
      role,
      purpose: template.purpose,
      reportsTo: agent.reportsTo === null ? null : slug(agent.reportsTo),
      editsReports: grant === "direct-reports",
      managesEffort: effortGrant === "reports",
      ...(webService === "allow" ? { webService: true as const } : {}),
      instructions: read("agents", folder, "AGENT.md"),
      roleInstructions: template.instructions,
      skills: assigned,
      files,
      workerRole,
      model: agent.model === undefined ? defaultModel : nonempty(agent.model, "model"),
    });
  }
  if (!agents.size) throw new Error("Empty factory");
  for (const agent of agents.values()) {
    const seen = new Set<string>();
    let current: string | null = agent.id;
    while (current !== null) {
      if (seen.has(current)) throw new Error("Reporting cycle at " + current);
      seen.add(current);
      const entry: AgentDefinition | undefined = agents.get(current);
      if (!entry) throw new Error("Unknown manager " + current);
      current = entry.reportsTo;
    }
  }
  return { id, shared, defaultModel, roles, agents, localAws: config.aws === "local-cli", autonomousGit: config.git === "autonomous" };
}

export function member(factory: FactoryDefinition, id: string) {
  const entry = factory.agents.get(id);
  if (!entry) throw new Error("Unknown agent " + id);
  return entry;
}

export function promptHash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function composeInstructions(factory: FactoryDefinition, agent: AgentDefinition, instructions: string) {
  return [
    "Your persistent LM identity is " + agent.name + " (" + agent.id + "). Role " + agent.role + ".",
    "Manager " + (agent.reportsTo ?? "none") + ". " + agent.purpose,
    factory.shared,
    agent.roleInstructions,
    instructions,
    "Check factory_inbox for current requests and replies. Use factory_directory to find peers.",
    ...(agent.files.size
      ? [
          "Use factory_file to read assigned reference material on demand.",
          ...Array.from(agent.files.keys(), (name) => "- " + name),
        ]
      : []),
    "Use factory_skill to read any of the following procedures on demand.",
    ...Array.from(agent.skills.values(), (skill) => "- " + skill.name + " — " + skill.description),
  ].join("\n\n");
}
