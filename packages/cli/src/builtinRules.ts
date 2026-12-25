import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadFactory, snapshot, type FactoryDefinition } from "@secondaxis/core";
import { atomicFile } from "./accounts";
import { claudeModelId } from "./models";

/** The team LM ships. Every project set up from it follows this version, whatever its own copy says. */
export const TEMPLATE = join(import.meta.dir, "../../../templates/software-factory");
/** In a project's team folder: what its copy was when LM wrote it. An older LM ignores the file. */
const RECORD = ".lm-template.json";
type Snapshot = Record<string, string>;
/** `own` is a team from a project's own template, which LM never changes. `used` is LM's version at the last start. */
type TeamRecord = { version: 1; own?: true; from: Snapshot; used: Snapshot };

const readRecord = (folder: string): TeamRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(join(folder, RECORD), "utf8"));
    if (record?.version === 1 && record.from && record.used) return record;
  } catch { /* A team set up before this record existed, or an unreadable record: work it out again. */ }
};

/** Written into every new team folder. */
export function recordTemplate(folder: string, source: string) {
  const shipped = realpathSync(source) === realpathSync(TEMPLATE), from = shipped ? snapshot(folder) : {};
  atomicFile(join(folder, RECORD), { version: 1, ...(shipped ? {} : { own: true }), from, used: from } satisfies TeamRecord);
}

/** Every version of LM's template up to the one that started to write records, oldest first. Each entry in the file
 *  has only what changed. New versions don't go here. */
function earlierVersions() {
  let last: Snapshot = {};
  return (JSON.parse(readFileSync(join(import.meta.dir, "templateVersions.json"), "utf8")) as Record<string, string | null>[]).map((changes) =>
    last = Object.fromEntries(Object.entries({ ...last, ...changes }).filter((e): e is [string, string] => e[1] !== null)));
}

/** For a team set up before records: the version of LM's template that its folder is closest to, or its own template.
 *  Setup writes a folder within moments. So a difference as old as the untouched texts came with the template, and a
 *  later one is a change made in the project. */
function workOut(folder: string): TeamRecord {
  const mine = snapshot(folder);
  const same = (version: Snapshot) => Object.keys(version).filter((key) => mine[key] === version[key]);
  const closeness = (version: Snapshot) => same(version).length - Object.keys(version).filter((key) => mine[key] === undefined).length;
  const from = earlierVersions().reduce((best, version) => closeness(version) > closeness(best) ? version : best);
  const changed = (key: string) => {
    let path = join(folder, key.split("#")[0]!);
    while (!existsSync(path)) path = dirname(path);
    return statSync(path).mtimeMs;
  };
  const written = Math.min(...same(from).filter((key) => !key.includes("#")).map(changed));
  const differs = Object.keys({ ...from, ...mine }).filter((key) => mine[key] !== from[key]);
  return written === Infinity || differs.some((key) => changed(key) <= written + 2000)
    ? { version: 1, own: true, from: {}, used: {} } : { version: 1, from, used: from };
}

/** The part of the team a key belongs to, as the host's log names it. */
const part = (key: string) => key.startsWith("factory.json#roles.") ? "roles/" + key.split(".")[2]
  : key.startsWith("factory.json#") ? "FACTORY.md" : key.split("/").slice(0, 2).join("/");

/**
 * Load a project's team. One set up from LM's template gets LM's current texts and roles for all that the project
 * did not change (see builtin.ts in core). The project's folder keeps its copy, so an older LM still starts on it.
 * A host passes `log`: it saves what it worked out and says in one line what is new since its last start.
 * A model that somebody wrote by hand without a version, such as "opus", is the exact model from here on, so every
 * list names what runs. The file stays as it is.
 */
export function loadTeam(folder: string, log?: (line: string) => void, template = TEMPLATE): FactoryDefinition {
  const team = currentTeam(folder, log, template);
  return { ...team, defaultModel: claudeModelId(team.defaultModel),
    agents: new Map([...team.agents].map(([id, agent]) => [id, { ...agent, model: claudeModelId(agent.model) }])) };
}

function currentTeam(folder: string, log: ((line: string) => void) | undefined, template: string) {
  const saved = readRecord(folder), record = saved ?? workOut(folder);
  if (record.own) {
    if (log && !saved) {
      atomicFile(join(folder, RECORD), record);
      log("Built-in agent rules · this project's team comes from its own template, so its texts stay as they are.");
    }
    return loadFactory(folder);
  }
  let team;
  try { team = loadFactory(folder, { root: template, from: record.from }); }
  catch (error) {
    // The project must start, also with a team that LM's current rules don't fit.
    team = loadFactory(folder);
    log?.("Built-in agent rules · not brought up to date, this project uses its own copy: " + (error instanceof Error ? error.message : error));
    return team;
  }
  const now = snapshot(template);
  if (!log || (saved && JSON.stringify(saved.used) === JSON.stringify(now))) return team;
  const mine = snapshot(folder), updated = new Set<string>(), kept = new Set<string>();
  for (const key of Object.keys(now)) {
    const agent = /^agents\/([^/]+)\//.exec(key)?.[1];
    if (now[key] === record.used[key] || (agent && !team.agents.has(agent)) || (mine[key] !== undefined && record.from[key] === undefined)) continue;
    updated.add(part(key));
    if (!key.includes("#") && mine[key] !== undefined && mine[key] !== record.from[key]) kept.add(key);
  }
  atomicFile(join(folder, RECORD), { ...record, used: now });
  if (updated.size) log("Built-in agent rules · brought up to date: " + [...updated].join(", ") + "." +
    (kept.size ? " This project's own text stays in " + [...kept].join(", ") + ", and LM's current text is added to it." : ""));
  return team;
}

/** Before the first agent with a role that LM added after this project was set up: write the role into the project's
 *  folder. An older LM could not start with an agent whose role is missing there. */
export function keepRole(folder: string, role: string) {
  const file = join(folder, "factory.json"), config = JSON.parse(readFileSync(file, "utf8"));
  const record = readRecord(folder);
  if (config.roles[role] || !record || record.own) return;
  const shipped = JSON.parse(readFileSync(join(TEMPLATE, "factory.json"), "utf8")).roles[role];
  if (!shipped) return;
  const texts = ["roles/" + role + "/ROLE.md", ...shipped.skills.map((name: string) => "skills/" + name + "/SKILL.md")]
    .filter((key) => !existsSync(join(folder, key)));
  const now = snapshot(TEMPLATE);
  const keys = [...texts, ...Object.keys(now).filter((key) => key.startsWith("factory.json#roles." + role + "."))];
  // The record comes first: a role without one would count as the project's own.
  atomicFile(join(folder, RECORD), { ...record, from: { ...record.from, ...Object.fromEntries(keys.map((key) => [key, now[key]!])) } });
  for (const key of texts) {
    mkdirSync(dirname(join(folder, key)), { recursive: true });
    writeFileSync(join(folder, key), readFileSync(join(TEMPLATE, key)));
  }
  config.roles[role] = shipped;
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
}
