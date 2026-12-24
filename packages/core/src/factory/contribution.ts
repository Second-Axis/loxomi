// Agents that a teammate brings to the team's Factory (task 981, docs/factory-team.md). The study on their computer
// writes this format, and the host reads it again before it keeps anything. It has no place for a permission, a hook, an
// account, an MCP server, a model or a login: a field that isn't listed here is refused by its name. Everything in it is
// text about an agent. It becomes an instruction only when the owner approves it.
import { hiddenCharacter } from "../policy/visible";

export type SkillFile = { path: string; text: string };
export type BroughtSkill = { id: string; description: string; text: string; files: SkillFile[] };
/** A check the agent makes on its own, such as every "1d". It starts only with the owner's yes. */
export type BroughtCheck = { every: string; check: string };
export type BroughtAgent = {
  id: string; name: string;
  /** What the agent does, and when it gets a job: one or two plain sentences each. */
  does: string; jobs: string;
  instructions: string; skills: BroughtSkill[]; schedule: BroughtCheck[];
};
export type Contribution = { version: 1; agents: BroughtAgent[] };

export const BRING_LIMITS = { bytes: 300_000, agents: 60, name: 60, line: 400, instructions: 30_000, skills: 20, skillText: 60_000,
  files: 40, fileText: 60_000, checks: 5, check: 500 } as const;
/** Says in plain words what is wrong with a contribution. */
export class BringError extends Error {}

const refuse = (message: string): never => { throw new BringError(message); };
/** Ids of a contribution fit an agent's id and a skill's name. */
export const bringId = (value: unknown): value is string => typeof value === "string" && value.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);

function object(value: unknown, where: string, allowed: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse(where + " isn't in the expected form.");
  for (const key of Object.keys(value)) if (!allowed.includes(key))
    refuse(where + " has " + JSON.stringify(key.slice(0, 60)) + ", which can't be brought along. Only names, descriptions, instructions, skills and schedules can.");
  return value as Record<string, unknown>;
}
/** file: the text of a file, which stays as it is. It may be empty. */
function text(value: unknown, where: string, max: number, file = false): string {
  if (typeof value !== "string" || value.includes("\0")) return refuse(where + " is missing.");
  const body = file ? value : value.replace(/\r\n/g, "\n").trim();
  if (!body && !file) refuse(where + " is empty.");
  if (body.length > max) refuse(where + " is longer than " + max.toLocaleString("en-US") + " characters.");
  const hidden = hiddenCharacter(body);
  if (hidden) refuse(where + " has a character that nobody can see: " + hidden + ".");
  return body;
}
const line = (value: unknown, where: string, max: number) => {
  const body = text(value, where, max);
  return body.includes("\n") ? refuse(where + " must fit on one line.") : body;
};
function list<T>(value: unknown, where: string, max: number, read: (item: unknown, index: number) => T): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return refuse(where + " must be a list.");
  if (value.length > max) refuse(where + " has more than " + max + " entries.");
  return value.map(read);
}
function id(value: unknown, where: string) {
  return bringId(value) ? value : refuse(where + " needs a short id of lowercase letters, numbers and hyphens.");
}
function unique<T>(items: T[], key: (item: T) => string, where: string) {
  const seen = new Set<string>();
  for (const item of items) { const k = key(item).toLowerCase(); if (seen.has(k)) refuse(where + " has " + key(item) + " twice."); seen.add(k); }
  return items;
}
function filePath(value: unknown, where: string) {
  const path = line(value, "A file's name in " + where, 160);
  // A relative path of plain names: it can't leave the skill's folder and can't be a hidden file.
  if (!/^[A-Za-z0-9_][\w.-]*(?:\/[A-Za-z0-9_][\w.-]*){0,5}$/.test(path) || path.includes("..")) refuse(where + " has a file with an unusable name: " + path + ".");
  if (path.toLowerCase() === "skill.md") refuse(where + " lists SKILL.md as a file. Its text belongs in the skill itself.");
  return path;
}

function skill(value: unknown, agent: string): BroughtSkill {
  const s = object(value, "A skill of " + agent, ["id", "description", "text", "files"]);
  const name = id(s.id, "A skill of " + agent), where = "The skill " + name;
  return { id: name, description: text(s.description, where + "'s description", BRING_LIMITS.line * 3), text: text(s.text, where + "'s text", BRING_LIMITS.skillText),
    files: unique(list(s.files, where + "'s files", BRING_LIMITS.files, (f) => {
      const file = object(f, "A file of " + where, ["path", "text"]), path = filePath(file.path, where);
      return { path, text: text(file.text, "The file " + path + " of " + where, BRING_LIMITS.fileText, true) };
    }), (f) => f.path, where) };
}
/** "every" in the words of a monitor ("30m", "6h", "1d"), between one minute and thirty days. */
export function bringEvery(value: unknown, where: string) {
  const m = typeof value === "string" ? /^([1-9]\d{0,4})(m|h|d)$/.exec(value) : null;
  const minutes = m ? Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2] as "m" | "h" | "d"] : 0;
  return minutes >= 1 && minutes <= 43_200 ? m![0] : refuse(where + " has a schedule LM can't read. Use every like \"30m\", \"6h\" or \"1d\", up to 30 days.");
}

export function readBroughtAgent(value: unknown): BroughtAgent {
  const a = object(value, "An agent", ["id", "name", "does", "jobs", "instructions", "skills", "schedule"]);
  const name = line(a.name, "An agent's name", BRING_LIMITS.name);
  return { id: id(a.id, name), name, does: text(a.does, "What " + name + " does", BRING_LIMITS.line), jobs: text(a.jobs, "When " + name + " gets a job", BRING_LIMITS.line),
    instructions: text(a.instructions, "The instructions of " + name, BRING_LIMITS.instructions),
    skills: unique(list(a.skills, "The skills of " + name, BRING_LIMITS.skills, (s) => skill(s, name)), (s) => s.id, name),
    schedule: list(a.schedule, "The schedule of " + name, BRING_LIMITS.checks, (c) => {
      const check = object(c, "A check of " + name, ["every", "check"]);
      return { every: bringEvery(check.every, name), check: text(check.check, "What " + name + " checks", BRING_LIMITS.check) };
    }) };
}

/** Read a contribution as strictly as it was described above. `forbidden` says why a text may not come along, if it may not. */
export function readContribution(value: unknown, forbidden: (text: string) => string | undefined = () => undefined): Contribution {
  if (JSON.stringify(value ?? null).length > BRING_LIMITS.bytes)
    refuse("These agents are too large together. Send fewer at once, or shorten them: " + BRING_LIMITS.bytes / 1000 + " KB fit.");
  const c = object(value, "The list of agents", ["version", "agents"]);
  if (c.version !== 1) refuse("This LM can't read these agents. Update LM on both computers, then try again.");
  const agents = unique(list(c.agents, "The list of agents", BRING_LIMITS.agents, readBroughtAgent), (a) => a.id, "The list");
  if (!agents.length) refuse("There is no agent to bring.");
  unique(agents, (a) => a.name, "The list");
  for (const a of agents) for (const [where, body] of agentTexts(a)) {
    const why = forbidden(body);
    if (why) refuse(where + " of " + a.name + " " + why);
  }
  return { version: 1, agents };
}

/** Every text of an agent, with what it is, in reading order. */
export function agentTexts(a: BroughtAgent): [string, string][] {
  return [["The name", a.name], ["The description", a.does], ["The description", a.jobs], ["The instructions", a.instructions],
    ...a.schedule.map((c): [string, string] => ["A check", c.check]),
    ...a.skills.flatMap((s): [string, string][] => [["The skill " + s.id, s.description], ["The skill " + s.id, s.text],
      ...s.files.map((f): [string, string] => ["The file " + f.path, f.text])])];
}

const READING = /\.(?:md|markdown|txt|json|jsonc|csv|tsv|ya?ml|toml|html?|css|svg)$/i;
/** The files of a skill that can be run. The owner's card names each of them. */
export const isScript = (file: SkillFile) => file.text.startsWith("#!") || !READING.test(file.path);
export const scriptsOf = (a: Pick<BroughtAgent, "skills">) => a.skills.flatMap((s) => s.files.filter(isScript).map((f) => s.id + "/" + f.path));
