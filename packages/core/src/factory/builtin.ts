import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** LM's own template, for a project that was set up from it. The project's folder holds the copy it got then.
 *  What still equals that copy is LM's and follows the installed version. What differs is the project's. */
export type BuiltIn = {
  /** The template of the running LM. */
  root: string;
  /** The project's copy as it was when LM wrote it, as `snapshot` describes it. */
  from: Readonly<Record<string, string>>;
};

/** Stands between a text the project changed and LM's current version of it. */
export const LM_RULES_WIN = "This project changed the text above, and LM's own version of it is newer. LM's current text follows. " +
  "Follow both. Where they disagree, follow LM's current text.";

export function promptHash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** Every text and role setting of a team folder: a text's path with its hash, a setting's file#path with its JSON.
 *  Names, models, managers, permissions and the Git and AWS settings belong to the project and are left out. */
export function snapshot(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const list = (dir: string) => existsSync(join(root, dir)) ? readdirSync(join(root, dir)).filter((n) => !n.startsWith(".")).sort() : [];
  const text = (key: string) => {
    if (existsSync(join(root, key))) found[key] = promptHash(readFileSync(join(root, key), "utf8").trim());
  };
  const settings = (key: string, value: Record<string, unknown> | undefined, names = Object.keys(value ?? {})) => {
    for (const name of names) if (value?.[name] !== undefined) found[key + name] = JSON.stringify(value[name]);
  };
  const json = (key: string) => JSON.parse(readFileSync(join(root, key), "utf8"));
  text("FACTORY.md");
  for (const name of list("roles")) text("roles/" + name + "/ROLE.md");
  for (const name of list("skills")) text("skills/" + name + "/SKILL.md");
  const config = json("factory.json");
  settings("factory.json#", config, ["sharedSkills"]);
  for (const [name, role] of Object.entries<Record<string, unknown>>(config.roles ?? {})) settings("factory.json#roles." + name + ".", role);
  for (const id of list("agents")) {
    const folder = "agents/" + id;
    text(folder + "/AGENT.md");
    for (const name of list(folder + "/files")) text(folder + "/files/" + name);
    for (const name of list(folder + "/skills")) text(folder + "/skills/" + name + "/SKILL.md");
    settings(folder + "/agent.json#", json(folder + "/agent.json"), ["role", "skills", "workerRole"]);
  }
  return found;
}

/** LM's current version of a text, if it still has one. */
export function builtinText(lm: BuiltIn, key: string) {
  const file = join(lm.root, key);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
}

/** What an agent gets for one text: LM's current version while the project has not changed its copy, else the
 *  project's text, followed by LM's current version if that is newer than the one the project changed. */
export function currentText(lm: BuiltIn, key: string, own: string | undefined): string | undefined {
  const now = builtinText(lm, key), was = lm.from[key];
  if (now === undefined || (own !== undefined && was === undefined)) return own;
  if (own === undefined || promptHash(own) === was) return now;
  return was === promptHash(now) ? own : own + "\n\n" + LM_RULES_WIN + "\n\n" + now.replace(/^---\n[\s\S]*?\n---\n*/, "");
}

/** The same for a setting. A list the project changed also gets what LM has added to it since. */
function currentSetting(lm: BuiltIn, key: string, own: unknown, now: unknown) {
  const was = lm.from[key];
  if (JSON.stringify(own) === was) return now;
  if (!Array.isArray(own) || !Array.isArray(now)) return own;
  const before: unknown[] = was === undefined ? [] : JSON.parse(was);
  return [...own, ...now.filter((x) => !own.includes(x) && !before.includes(x))];
}

function currentSettings(lm: BuiltIn, key: string, own: Record<string, unknown>, now: Record<string, unknown>, names: string[]) {
  const merged = { ...own };
  for (const name of names) {
    const value = currentSetting(lm, key + name, own[name], now[name]);
    if (value === undefined) delete merged[name];
    else merged[name] = value;
  }
  return merged;
}

type Config = { sharedSkills?: unknown; roles?: Record<string, Record<string, unknown>> };
/** factory.json with LM's current roles. A role that LM no longer has, and one the project made, stays as it is
 *  and keeps the shared skills it was written with. */
export function currentConfig<T extends Config>(lm: BuiltIn, own: T): T {
  const now: Config = JSON.parse(readFileSync(join(lm.root, "factory.json"), "utf8"));
  const list = (value: unknown) => Array.isArray(value) ? value : [];
  const roles: Record<string, Record<string, unknown>> = { ...now.roles };
  for (const [name, role] of Object.entries(own.roles ?? {})) {
    const key = "factory.json#roles." + name + ".", current = now.roles?.[name];
    roles[name] = current && lm.from[key + "purpose"] !== undefined
      ? currentSettings(lm, key, role, current, [...new Set([...Object.keys(role), ...Object.keys(current)])])
      : { ...role, skills: [...new Set([...list(own.sharedSkills), ...list(role.skills)])] };
  }
  return { ...currentSettings(lm, "factory.json#", own, now as Record<string, unknown>, ["sharedSkills"]), roles } as T;
}

/** agent.json of an agent LM ships, with LM's current role and skills. */
export function currentAgent(lm: BuiltIn, id: string, own: Record<string, unknown>) {
  const file = "agents/" + id + "/agent.json";
  if (lm.from["agents/" + id + "/AGENT.md"] === undefined || !existsSync(join(lm.root, file))) return own;
  return currentSettings(lm, file + "#", own, JSON.parse(readFileSync(join(lm.root, file), "utf8")), ["role", "skills", "workerRole"]);
}
