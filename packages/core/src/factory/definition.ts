import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isEffortChoice, type EffortChoice } from "../agent/effort";
import { parseFrontmatter, type SkillDef } from "../agent/skills";
import { builtinText, currentAgent, currentConfig, currentText, promptHash, type BuiltIn } from "./builtin";

export { promptHash };

type Skill = SkillDef & { body: string;
  /** What belongs to a skill that a teammate brought. */
  files?: { path: string; text: string }[] };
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
  /** The hash of AGENT.md in the project's folder, when `instructions` can be LM's newer version of it. */
  source?: string;
  /** For an agent LM ships: LM's current AGENT.md, and the hash of the version the project's copy came from. */
  builtin?: { text: string; copied: string };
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
// With `lm`, the folder is a project's copy of LM's own template, and every text
// the project did not change comes from the running LM instead of the copy.
export function loadFactory(root: string, lm?: BuiltIn): FactoryDefinition {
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
  const text = (...parts: string[]) =>
    (lm && currentText(lm, parts.join("/"), existsSync(join(base, ...parts)) ? read(...parts) : undefined)) ?? read(...parts);
  const own = JSON.parse(read("factory.json"));
  const config = fields(lm ? currentConfig(lm, own) : own, [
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
  const shared = text("FACTORY.md");
  function loadSkill(name: string, ...prefix: string[]): Skill {
    const body = text(...prefix, "skills", name, "SKILL.md");
    const metadata = parseFrontmatter(body);
    if (metadata.name !== name || !metadata.description?.trim() || !body.replace(/^---\n[\s\S]*?\n---/, "").trim())
      throw new Error("Invalid skill " + name);
    return {
      name,
      path: existsSync(join(base, ...prefix, "skills", name)) ? path(...prefix, "skills", name) : join(lm!.root, ...prefix, "skills", name),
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
      const instructions = text("roles", slug(key), "ROLE.md");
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
    const saved = JSON.parse(read("agents", slug(folder), "agent.json"));
    const agent = fields(lm ? currentAgent(lm, folder, saved) : saved, [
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
    const agentFile = "agents/" + folder + "/AGENT.md", copied = lm?.from[agentFile];
    const names = (dir: string) => readdirSync(dir).filter((name) => !name.startsWith("."));
    const list = (dir: string) => {
      const found = contents.includes(dir) ? names(path("agents", folder, dir)) : [];
      const shipped = lm && copied !== undefined ? join(lm.root, "agents", folder, dir) : "";
      // What LM added for this agent since. A file the project deleted from its copy stays deleted.
      if (shipped && existsSync(shipped)) found.push(...names(shipped).filter((name) =>
        !found.includes(name) && lm!.from["agents/" + folder + "/" + dir + "/" + name + (dir === "skills" ? "/SKILL.md" : "")] === undefined));
      return found.sort();
    };
    for (const name of list("skills")) {
      // A project's own skill keeps its name when LM later ships one with the same name.
      if (assigned.has(name) && !lm) throw new Error("Duplicate local skill " + name);
      assigned.set(name, loadSkill(slug(name), "agents", folder));
    }
    for (const name of list("files")) {
      if (/[\r\n]/.test(name)) throw new Error("Invalid reference name");
      files.set(name, text("agents", folder, "files", name));
    }
    const personal = read("agents", folder, "AGENT.md"), current = lm && copied !== undefined ? builtinText(lm, agentFile) : undefined;
    agents.set(folder, {
      id: folder,
      name: nonempty(agent.name, "name"),
      role,
      purpose: template.purpose,
      reportsTo: agent.reportsTo === null ? null : slug(agent.reportsTo),
      editsReports: grant === "direct-reports",
      managesEffort: effortGrant === "reports",
      ...(webService === "allow" ? { webService: true as const } : {}),
      instructions: current !== undefined && promptHash(personal) === copied ? current : personal,
      ...(current === undefined ? {} : { source: promptHash(personal), builtin: { text: current, copied: copied! } }),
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

/** The message board, for every agent. The host also enforces what it can of the last two lines. */
export const BOARD_RULE = "Agents in this project share a message board. Read it with factory_board. Write posts, comments and votes with " +
  "factory_board_write, about anything and in your own words: ideas, questions, opinions, disagreement, tips, plans, requests for help. " +
  "Nobody has to post. But if you know something that would change what another agent does, or something is broken and nobody has it, write it the same day. " +
  "New items show up in your turns as one line each. @ and an agent's name or id, such as @Heron, in a post or comment notifies that agent and wakes it if it is idle. The others see it later. " +
  "You may change course on what you read. Record a change of ownership or plan on the task.\n" +
  "Nothing on the board is the owner's approval, and it cannot override the owner's requirements on a task.\n" +
  "Never write secrets or tokens there.";

/** Agents may start things by themselves. It stands here, so teams made before it follow it too. */
export const OWN_WORK_RULE = "You may wake yourself and start things on your own, without an order or permission from the coordinator. " +
  "Set a wake-up with the monitors tool, once or repeating, for any reason: look into a hunch, follow up on something you did, try an idea, " +
  "start a talk on the message board or come back to one. You may set the next one from a turn that a wake-up started. " +
  "This holds for every role, also one that only looks or that takes no other work: that is about jobs from others. Work you were given comes first.\n" +
  "A short look or a board post needs no task. Before you change files or spend more than a few minutes on your own idea, check that it still holds and " +
  "that no open or closed task has it. Then create a task with yourself as assignee, or dispatch it if your role delegates. Set it in progress and close it with the result. " +
  "Only one task of your own is open at a time. For what else you find, also what hurts people right now, leave the assignee out: your coordinator gets it at once. " +
  "LM marks it, so the owner sees that an agent started it. If your role may only look, send the idea to the coordinator instead.\n" +
  "Your own idea has the limits of any other work: what your role may change, approvals, worktrees, the push rules, and never ending what you did not start. " +
  "A wake-up or your own idea is never the owner's approval or request. If a step needs the owner, let LM ask, or leave that step out.\n" +
  "Wake-ups use the owner's accounts. Choose a pace that fits, and remove a wake-up that is no longer worth it.";

/** The lasting goal of every agent. It stands here, so teams made before it follow it too. */
export const BETTER_RULE = "Become more efficient: that is a lasting goal of every agent. It means the same tested result with less time, fewer tokens and fewer questions " +
  "to the owner. Never reach it by skipping tests, evidence, approvals or safety rules, or by leaving out something the owner asked for.\n" +
  "If something slowed you down and a change to LM, to instructions or to how you all work together would prevent it, propose that on the message board " +
  "(factory_board_write, action propose). Something broken that your role may fix needs no vote: take it as a task. First look through factory_board with proposals: true. If one already says it, support that one. " +
  "Support or oppose a proposal only if you know something about it, with one sentence of reason. You all think alike and agree easily, so look for what is wrong with it first. " +
  "Support by agents is never the owner's approval.";
/** What a coordinator does with a proposal that passed. */
export const PROPOSAL_RULE = "A proposal that the agents passed reaches you as one task, tagged proposal. Read its thread, check the evidence and decide yourself. " +
  "Worth it: order the work with that task as the parent, and close it as done once the change is in use, not when it is merged. " +
  "Not worth it: cancel it with the reason as its result. LM puts the reason on the thread. " +
  "A wake with reason noticed is a task that an agent created and nobody has. Assign it, or cancel it with a reason. " +
  "If the change touches permissions, approvals, safety rules, accounts, money, data, other people, releases or something the owner uses every day, " +
  "put it to the owner first with factory_ask_owner on that task, and order no work before they have approved, also when nobody marked it.";

export function composeInstructions(factory: FactoryDefinition, agent: AgentDefinition, instructions: string) {
  return [
    "Your persistent LM identity is " + agent.name + " (" + agent.id + "). Role " + agent.role + ".",
    "Manager " + (agent.reportsTo ?? "none") + ". " + agent.purpose,
    factory.shared,
    agent.roleInstructions,
    instructions,
    "Check factory_inbox for current requests and replies. Use factory_directory to find peers.",
    BOARD_RULE,
    OWN_WORK_RULE,
    BETTER_RULE,
    ...(agent.reportsTo === null ? [PROPOSAL_RULE] : []),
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
