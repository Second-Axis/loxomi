import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { FactoryRuntime, loadFactory, type Engine } from "@secondaxis/core";
import { ask } from "./input";
import { modelChoice, modelChoices } from "./models";
import { Accounts, atomicFile, label, privateDir } from "./accounts";
import { lockAgentDirectory, workspaceId } from "./agentStore";
import { runnableAccounts } from "./subscriptions";
import { loadTeam, recordTemplate, TEMPLATE } from "./builtinRules";

const usage = [
  "lm factory init [DIR] [--template DIR] [--defaults | --all MODEL | --model ID=MODEL ... --workers MODEL]",
  "lm factory inspect [DIR [AGENT]]",
  "lm factory upgrade [DIR] [--dry-run]   (adds only the root orchestrator's missing permissions.manageEffort)",
  "Without DIR, initialize this workspace for lm agents start. With DIR, create a standalone copy.",
].join("\n");
const canonical = (value: string) => {
  const choice = modelChoice(value);
  return choice.id ?? choice.arg;
};

/** The model every agent of a one-provider team uses. */
const ONLY: Record<Engine, string> = { claude: "claude-opus-5-6", codex: "gpt-6.3-astra" };
/** The accounts a host can run turns on, as runnableAccounts (subscriptions.ts) reads them. */
export type AccountSource = () => Promise<readonly { provider: Engine }[]>;
/** Written when a team is created before any account is connected: the models it got then. */
const PENDING = "pending-models.json";
type Pending = { models: Record<string, string>; defaultModel: string };

/** The first start of a workspace creates its team with nothing to answer. A workspace that already has
 *  agents keeps them. On a host limited to one provider (--mode), or whose connected accounts (setup tokens,
 *  Codex accounts, Claude sign-ins, the existing Codex login) are all one kind, every agent uses a model that
 *  provider runs. With no account yet, the team gets the template's models and repickModels decides them
 *  once, when the first account appears. */
export async function ensureFactory(workspace: { root: string; cwd: string }, print = (text: string) => console.log(text), mode?: Engine,
  accounts: AccountSource = () => runnableAccounts(new Accounts(workspace.root), { preferred: "claude" })) {
  const state = join(workspace.root, "agents", workspaceId(workspace.cwd));
  if (existsSync(join(state, "factory")) || existsSync(join(state, "agents.db"))) return false;
  const providers = new Set(mode ? [mode] : (await accounts()).map((a) => a.provider));
  const only = providers.size === 1 ? ONLY[[...providers][0]!] : undefined;
  await factoryCommand(["init", ...(only ? ["--all", only] : ["--defaults"])], async () => { throw new Error("Unexpected question"); }, () => {}, workspace);
  const marker = join(state, PENDING);
  if (providers.size) rmSync(marker, { force: true });
  else {
    const team = loadFactory(join(state, "factory"));
    const pending: Pending = { models: Object.fromEntries([...team.agents.values()].map((a) => [a.id, a.model])), defaultModel: team.defaultModel };
    atomicFile(marker, pending);
  }
  print("New team created. It studies this project first and then sets up the agents it needs.");
  return true;
}

/** True while a team made before any account still takes the first accounts' models (repickModels). */
export function modelsPending(state: string) {
  return existsSync(join(state, PENDING));
}

/**
 * Once, for a team created before any account was connected (ensureFactory): when the host first sees
 * accounts, a team whose models nobody changed since takes the models those accounts run, as if it had been
 * created now. Accounts of one provider give every agent and new workers that provider's model; both keep the
 * template's mix. A team whose models were changed keeps them. Returns the models written, or undefined when
 * nothing changed. With no accounts it keeps waiting.
 */
export function repickModels(state: string, providers: ReadonlySet<Engine>): Pending | undefined {
  const marker = join(state, PENDING);
  if (!providers.size || !existsSync(marker)) return;
  try {
    const pending = JSON.parse(readFileSync(marker, "utf8")) as Pending;
    if (providers.size !== 1) return;
    const dest = join(state, "factory");
    const team = loadFactory(dest);
    const untouched = team.defaultModel === pending.defaultModel && team.agents.size === Object.keys(pending.models).length &&
      [...team.agents.values()].every((a) => pending.models[a.id] === a.model);
    if (!untouched) return;
    const model = ONLY[[...providers][0]!];
    if (pending.defaultModel === model && Object.values(pending.models).every((m) => m === model)) return;
    const models = Object.fromEntries(Object.keys(pending.models).map((id) => [id, model]));
    for (const id of Object.keys(models)) updateConfig(join(dest, "agents", id, "agent.json"), { model });
    updateConfig(join(dest, "factory.json"), { defaultModel: model });
    loadFactory(dest);
    return { models, defaultModel: model };
  } finally {
    rmSync(marker, { force: true });
  }
}

function summary(value: string) {
  return modelChoices().find((c) => c.id === value || c.arg === value)?.summary ?? value;
}

function updateConfig(path: string, changes: Record<string, string>) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(data, changes);
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

export async function factoryCommand(argv: string[], question = ask, print = (text: string) => console.log(text),
  workspace = { root: new Accounts().root, cwd: process.cwd() }) {
  const {
    values,
    positionals: [action, dir, agent, ...rest],
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      template: { type: "string" },
      defaults: { type: "boolean" },
      model: { type: "string", multiple: true },
      workers: { type: "string" },
      all: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || !action) return print(usage);
  if (rest.length || dir === "") throw new Error(usage);
  const state = join(workspace.root, "agents", workspaceId(workspace.cwd));
  const dest = dir ? resolve(dir) : join(state, "factory");
  if (action === "inspect" && !Object.keys(values).length) {
    if (!existsSync(dest)) throw new Error("No factory here. Run lm factory init first.");
    const runtime = new FactoryRuntime(loadTeam(dest), ":memory:");
    try {
      if (agent) print(runtime.instructions(agent));
      else
        print(JSON.stringify({ agents: runtime.directory(), workers: runtime.definition.defaultModel }, null, 2));
    } finally {
      runtime.close();
    }
    return;
  }
  if (action === "upgrade") {
    // The scope is fixed in code, so there is no --template here.
    if (agent || values.defaults || values.model || values.workers !== undefined || values.all !== undefined || values.template !== undefined) throw new Error(usage);
    // Lock whenever the target is this workspace's live instance, however it was named.
    const live = !dir || (existsSync(join(state, "factory")) && existsSync(dest) && realpathSync(dest) === realpathSync(join(state, "factory")));
    return upgradeFactory(dest, values["dry-run"] === true, live ? state : undefined, print);
  }
  if (action !== "init" || agent || values["dry-run"] || ((values.defaults || values.all !== undefined) && (values.model || values.workers)) || (values.defaults && values.all !== undefined)) throw new Error(usage);
  if (existsSync(dest)) {
    if (dir || Object.keys(values).length) throw new Error("Destination already exists. Existing definitions were preserved.");
    const existing = loadFactory(dest);
    print("Already initialized · " + existing.agents.size + " members · " + dest);
    print("Use lm agents start and lm agents list.");
    return;
  }
  const source = realpathSync(values.template ?? TEMPLATE);
  const definition = loadFactory(source);
  const selected = new Map<string, string>();
  for (const item of definition.agents.values()) {
    label(item.id);
    selected.set(item.id, item.model);
  }
  let workers = definition.defaultModel;
  // The models this init writes. Asked interactively, the recommended ones come first.
  const show = () => {
    for (const [id, model] of selected) print(definition.agents.get(id)!.name + " (" + id + ") · " + summary(model));
    print("New workers · " + summary(workers));
  };
  let shown = false;
  if (values.all !== undefined) {
    for (const id of selected.keys()) selected.set(id, values.all);
    workers = values.all;
  } else if (values.model || values.workers !== undefined) {
    for (const entry of values.model ?? []) {
      const key = entry.split("=")[0]!;
      if (!entry.includes("=") || !selected.has(key)) throw new Error("Expected an existing agent ID=MODEL");
      selected.set(key, entry.slice(key.length + 1));
    }
    workers = values.workers ?? workers;
  } else if (!values.defaults) {
    show();
    const answer = (await question("Keep recommended models? Enter yes or no.", "yes")).toLowerCase();
    if (answer === "no" || answer === "n") {
      print(modelChoices().map((m) => m.arg + " · " + m.summary).join("\n"));
      for (const [id, value] of selected) selected.set(id, await question(id, value));
      workers = await question("New workers", workers);
    } else if (answer !== "yes" && answer !== "y") throw new Error("Initialization cancelled");
    else shown = true;
  }
  workers = canonical(workers);
  for (const [id, model] of selected) selected.set(id, canonical(model));

  // Reserve an empty directory. Never follow links to mutable source material
  // when writing the chosen models into the independent instance.
  let parent = dirname(dest);
  while (!existsSync(parent)) parent = dirname(parent);
  const existing = realpathSync(parent);
  if (existing === source || existing.startsWith(source + sep))
    throw new Error("Choose a destination outside the template");
  const lock = dir ? undefined : lockAgentDirectory(privateDir(state));
  try {
    if (!dir && existsSync(join(state, "agents.db")))
      throw new Error("This workspace has a previous roster. Back it up with lm agents reset --all before switching factories.");
    mkdirSync(dirname(dest), { recursive: true });
    const staging = mkdtempSync(join(dirname(dest), ".init-"));
    try {
      copyTemplate(source, staging, workers, selected);
      if (existsSync(dest)) throw new Error("Destination already exists.");
      renameSync(staging, dest);
    } finally {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    }
  } finally { lock?.close(); }
  if (!shown) show();
  print("Created " + dest + ". No agents started.");
  if (!dir) print("Run lm agents start to start this factory.");
}

/**
 * The one change an upgrade can make (#1432): the instance agent "orchestrator",
 * when it is the root coordinator (reportsTo null, role coordinator) and its
 * permissions.manageEffort key is absent, gets manageEffort "reports". A present
 * value ("none", "reports" or anything else) is never touched, and no other key
 * or agent is ever added, changed or removed, so a permission the owner deleted
 * never comes back. The dry run prints the same computation without writing. It
 * applies at the next host start; nothing applies at startup.
 */
function upgradeFactory(dest: string, dryRun: boolean, state: string | undefined, print: (text: string) => void) {
  if (!existsSync(dest)) throw new Error("No factory here. Run lm factory init first.");
  let lock: ReturnType<typeof lockAgentDirectory> | undefined;
  if (state) {
    try { lock = lockAgentDirectory(privateDir(state)); }
    catch (error) {
      if (/already running/.test(String((error as Error).message))) throw new Error("Stop agents first; it applies at the next start.");
      throw error;
    }
  }
  try {
    const definition = loadFactory(dest);
    const folder = join(dest, "agents", "orchestrator");
    const path = join(folder, "agent.json");
    if (!existsSync(path) || !definition.agents.has("orchestrator"))
      return print("No change · this Factory has no orchestrator agent, so upgrade adds nothing · " + dest);
    if (lstatSync(folder).isSymbolicLink() || lstatSync(path).isSymbolicLink())
      throw new Error("Refusing to follow a link at " + path);
    const orchestrator = definition.agents.get("orchestrator")!;
    if (orchestrator.reportsTo !== null || orchestrator.role !== "coordinator")
      return print("No change · orchestrator is not the root coordinator (reportsTo null, role coordinator), so upgrade adds nothing · " + dest);
    const before = readFileSync(path, "utf8");
    const data = JSON.parse(before) as { permissions?: Record<string, unknown> };
    if (data.permissions && Object.hasOwn(data.permissions, "manageEffort"))
      return print("Up to date · no permission keys to add · " + dest);
    data.permissions = { ...(data.permissions ?? {}), manageEffort: "reports" };
    // Keep the file's own indentation and final newline, so the only change is the added key.
    const indent = /^([ \t]+)"/m.exec(before)?.[1] ?? "";
    const after = JSON.stringify(data, null, indent) + (before.endsWith("\n") ? "\n" : "");
    print((dryRun ? "Would add " : "Added ") + 'orchestrator · permissions.manageEffort = "reports"');
    if (dryRun) return print("Dry run · nothing written.");
    writeFileSync(path, after);
    try { loadFactory(dest); }
    catch (error) {
      writeFileSync(path, before);
      throw new Error("Upgrade rolled back: " + (error as Error).message);
    }
    print("Upgraded " + dest + ". It applies at the next lm agents start.");
  } finally { lock?.close(); }
}

function copyTemplate(source: string, dest: string, workers: string, selected: Map<string,string>) {
  cpSync(source, dest, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: (file) => {
      const parts = relative(source, file).split(sep);
      if (parts.some((p) => p.startsWith("."))) return false;
      if (file !== source && !["agents", "skills", "roles", "FACTORY.md", "factory.json", "README.md"].includes(parts[0]!))
        return false;
      if (realpathSync(file) !== file) throw new Error("Template must not contain links");
      return true;
    },
  });
  updateConfig(join(dest, "factory.json"), { id: "factory-" + crypto.randomUUID(), defaultModel: workers });
  for (const [id, model] of selected) updateConfig(join(dest, "agents", id, "agent.json"), { model });
  recordTemplate(dest, source);
  loadFactory(dest);
}
