// Provider configuration: where it lives, how it's resolved, and the
// first-run setup that creates it.
//
// Precedence is env > file, always. SECONDAXIS_* variables keep working
// exactly as before (CI, `set -a && . ./.env`, one-off overrides), and the
// stored config only fills the gaps. That way adding a config file can never
// change the behaviour of an environment that already worked.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig } from "@secondaxis/providers";
import { mergePolicy, type Contract, type McpServerSpec, type PolicyMap } from "@secondaxis/core";
import { CLI } from "./commandName";
import { curlFetch } from "./curl-fetch";
import * as input from "./input";
import * as ui from "./ui";

export type ProviderKind = "anthropic" | "openai-compatible" | "bedrock";

export interface StoredConfig {
  provider: ProviderKind;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  region?: string;
  /** Exa key enabling the web_search tool. Optional — without it the agent
   *  simply has no search tool. */
  exaApiKey?: string;
  /** MCP servers to mount at startup, by name. Stdio only for now:
   *  { "jira": { "command": "bun", "args": ["path/to/server.ts"] } } */
  mcpServers?: Record<string, McpServerSpec>;
}

/** Everything durable lives in one directory: ~/.secondaxis (legacy ~/.sah is
 *  honoured if it already exists and the new dir does not). */
export function dataDir(): string {
  if (process.env.LOXOMI_NATIVE === "1") {
    const root = join(homedir(), ".loxomi");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return root;
  }
  const preferred = join(homedir(), ".secondaxis");
  const legacy = join(homedir(), ".sah");
  if (!existsSync(preferred) && existsSync(legacy)) return legacy;
  mkdirSync(preferred, { recursive: true });
  return preferred;
}

export function configPath(): string {
  return join(dataDir(), "config.json");
}

/** SECONDAXIS_* wins; SAH_* accepted as the legacy prefix. */
export function env(name: string): string | undefined {
  return process.env[`SECONDAXIS_${name}`] ?? process.env[`SAH_${name}`];
}

export function readConfig(): StoredConfig | null {
  const path = configPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredConfig;
    if (!parsed || typeof parsed.provider !== "string" || typeof parsed.model !== "string") return null;
    return parsed;
  } catch {
    // A corrupt config should send the user through setup, not crash the CLI.
    return null;
  }
}

/**
 * Write the config 0600. The API key lands in a plaintext file in the user's
 * home directory — the same trade `gh`, `aws`, and `npm` make. It is readable
 * by anything running as this user; an OS keychain would be the stronger
 * option if that matters here.
 */
export function writeConfig(config: StoredConfig): string {
  const path = configPath();
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600); // an existing file keeps its old mode without this
  return path;
}

const PROVIDER_LABELS: Record<ProviderKind, string> = {
  anthropic: "Anthropic",
  "openai-compatible": "OpenAI-compatible",
  bedrock: "Amazon Bedrock",
};

// Suggestions only — any model id the provider accepts is valid, so the menu
// always offers a free-text escape rather than pinning the user to this list.
// Shared by first-run setup and the /model command: one list, never a copy.
export const ANTHROPIC_MODELS = [
  { id: "claude-opus-5-5", hint: "most capable" },
  { id: "claude-sonnet-5-5", hint: "balanced speed and intelligence" },
  { id: "claude-haiku-5-5", hint: "fastest, cheapest" },
];

const paint = (line: string, kind: "question" | "option" | "hint") =>
  kind === "question"
    ? ui.paint(line, ui.c.bold)
    : kind === "hint"
      ? ui.paint(line, ui.c.gray)
      : line;

/** The first-run interview. Returns the config; the caller decides to save. */
export async function runSetup(existing: StoredConfig | null): Promise<StoredConfig> {
  console.log(
    ui.banner("setup", existing ? "editing config" : "first run", [
      { label: "config", value: configPath().replace(homedir(), "~") },
    ]),
  );
  console.log(ui.metaLine(ui.symbols.bullet, "env vars (SECONDAXIS_*) always override this file"));
  console.log("");

  const provider = await input.choose<ProviderKind>(
    "Which provider?",
    (Object.keys(PROVIDER_LABELS) as ProviderKind[]).map((kind) => ({
      value: kind,
      label: PROVIDER_LABELS[kind],
      hint:
        kind === "anthropic"
          ? "Claude models direct from Anthropic — needs an API key"
          : kind === "openai-compatible"
            ? "OpenAI, DeepSeek, Together, vLLM, Ollama, … — needs a base URL and key"
            : "credentials from the standard AWS chain",
    })),
    paint,
  );

  const config: StoredConfig = { provider, model: "" };

  if (provider === "anthropic") {
    console.log("");
    config.model = await input.choose<string>(
      "Which model?",
      [
        ...ANTHROPIC_MODELS.map((m) => ({ value: m.id, label: m.id, hint: m.hint })),
        { value: "", label: "something else", hint: "type the model id yourself" },
      ],
      paint,
    );
    if (!config.model) config.model = await input.askRequired("  model id");
    console.log("");
    console.log(ui.metaLine(ui.symbols.bullet, `the key is stored in ${configPath().replace(homedir(), "~")} (mode 0600, not encrypted)`));
    config.apiKey = await input.askRequired("  API key");
    const baseUrl = await input.ask("  base URL (blank for Anthropic's)");
    if (baseUrl) config.baseUrl = baseUrl;
  } else if (provider === "openai-compatible") {
    console.log("");
    config.baseUrl = await input.askRequired("  base URL (e.g. https://api.deepseek.com/v1)");
    config.model = await input.askRequired("  model id");
    console.log("");
    console.log(ui.metaLine(ui.symbols.bullet, `the key is stored in ${configPath().replace(homedir(), "~")} (mode 0600, not encrypted)`));
    config.apiKey = await input.askRequired("  API key");
  } else {
    console.log("");
    config.model = await input.askRequired("  model id (e.g. anthropic.claude-opus-5)");
    const region = await input.ask("  AWS region", process.env.AWS_REGION ?? "us-east-1");
    if (region) config.region = region;
  }

  console.log("");
  console.log(ui.metaLine(ui.symbols.bullet, "optional: a key from exa.ai adds a web_search tool (free tier available)"));
  const exa = await input.ask("  Exa API key (blank to skip)");
  if (exa) config.exaApiKey = exa;

  return config;
}

/** A config mid-resolution: every field may still be absent. */
interface PartialConfig {
  provider: ProviderKind | undefined;
  model: string | undefined;
  apiKey: string | undefined;
  baseUrl: string | undefined;
  region: string | undefined;
}

/** What the stored config plus the environment add up to, before validation. */
function merged(stored: StoredConfig | null): PartialConfig {
  const kind = env("PROVIDER") ?? stored?.provider;
  return {
    provider: kind as ProviderKind | undefined,
    model: env("MODEL") ?? stored?.model,
    apiKey: env("API_KEY") ?? stored?.apiKey,
    baseUrl: env("BASE_URL") ?? stored?.baseUrl,
    region: process.env.AWS_REGION ?? stored?.region,
  };
}

/** Missing pieces for this provider — empty means good to go. */
function missing(config: PartialConfig): string[] {
  const gaps: string[] = [];
  if (!config.provider) gaps.push("provider");
  if (!config.model) gaps.push("model");
  if (config.provider === "anthropic" && !config.apiKey) gaps.push("API key");
  if (config.provider === "openai-compatible") {
    if (!config.apiKey) gaps.push("API key");
    if (!config.baseUrl) gaps.push("base URL");
  }
  return gaps;
}

function toProviderConfig(config: PartialConfig): ProviderConfig {
  const fetchOverride = env("FETCH") === "curl" ? { fetchFn: curlFetch } : {};
  const model = config.model!;
  if (config.provider === "anthropic") {
    return {
      type: "anthropic",
      apiKey: config.apiKey!,
      model,
      ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
      ...fetchOverride,
    };
  }
  if (config.provider === "bedrock") {
    return { type: "bedrock", model, ...(config.region ? { region: config.region } : {}) };
  }
  return { type: "openai-compatible", apiKey: config.apiKey!, baseUrl: config.baseUrl!, model, ...fetchOverride };
}

/**
 * Resolve a usable provider config, running first-run setup when the
 * environment and the stored file between them come up short.
 *
 * `interactive: false` (used by `run` and `serve`, which may be scripted)
 * fails with a message instead of blocking on a prompt no one will answer.
 */
export async function resolveProviderConfig(opts: { interactive: boolean } = { interactive: true }): Promise<ProviderConfig> {
  const stored = readConfig();
  let config = merged(stored);
  let gaps = missing(config);

  if (gaps.length > 0) {
    const canPrompt = opts.interactive && Boolean(process.stdin.isTTY);
    if (!canPrompt) {
      throw new Error(
        [
          `no provider configured (missing: ${gaps.join(", ")})`,
          `run \`${CLI} config\` to set one up, or export SECONDAXIS_PROVIDER / SECONDAXIS_MODEL / SECONDAXIS_API_KEY`,
        ].join("\n  "),
      );
    }
    const created = await runSetup(stored);
    const path = writeConfig(created);
    console.log("");
    console.log(ui.metaLine(ui.symbols.ok, `saved to ${path.replace(homedir(), "~")}`, ui.c.green));
    // Re-merge so env still wins over what we just wrote.
    config = merged(created);
    gaps = missing(config);
    if (gaps.length > 0) throw new Error(`still missing: ${gaps.join(", ")}`);
  }

  return toProviderConfig(config);
}

/**
 * MCP servers to mount: personal config plus the project's
 * `.secondaxis/mcp.json` ({ "mcpServers": { ... } }), with the project winning
 * on a name collision — the same precedence skills use.
 */
export interface GatewayRef {
  url: string;
  token: string;
}

export function mcpServerSpecs(workspaceDir: string): Record<string, McpServerSpec> {
  const personal = readConfig()?.mcpServers ?? {};
  let project: Record<string, McpServerSpec> = {};
  const projectPath = join(workspaceDir, ".secondaxis", "mcp.json");
  if (existsSync(projectPath)) {
    try {
      const parsed = JSON.parse(readFileSync(projectPath, "utf8")) as { mcpServers?: Record<string, McpServerSpec> };
      project = parsed?.mcpServers ?? {};
    } catch {
      console.error(`warning: ${projectPath} is not valid JSON — ignoring it`);
    }
  }
  return { ...personal, ...project };
}

/** The MCP servers that come from the owner's own config, not the project's committed .secondaxis/mcp.json.
 *  A project entry with the same name replaces the personal one (mcpServerSpecs), so it is shared, not personal. */
export function personalMcpServers(workspaceDir: string): string[] {
  const personal = Object.keys(readConfig()?.mcpServers ?? {});
  const projectPath = join(workspaceDir, ".secondaxis", "mcp.json");
  let project: Record<string, unknown> = {};
  try {
    if (existsSync(projectPath)) project = (JSON.parse(readFileSync(projectPath, "utf8")) as { mcpServers?: Record<string, unknown> })?.mcpServers ?? {};
  } catch { project = {}; }
  return personal.filter((name) => !Object.hasOwn(project, name));
}

/**
 * The integration gateway, if one is configured: env first
 * (SECONDAXIS_GATEWAY_URL / SECONDAXIS_GATEWAY_TOKEN), then the project's
 * `.secondaxis/mcp.json` `gateway` field. With a gateway configured, MCP
 * servers mount THROUGH it — connections live there, warm and shared — and
 * the harness never spawns or dials an MCP server itself.
 */
export function gatewayRef(workspaceDir: string): GatewayRef | null {
  const envUrl = env("GATEWAY_URL");
  const envToken = env("GATEWAY_TOKEN");
  if (envUrl && envToken) return { url: envUrl, token: envToken };
  const projectPath = join(workspaceDir, ".secondaxis", "mcp.json");
  if (existsSync(projectPath)) {
    try {
      const parsed = JSON.parse(readFileSync(projectPath, "utf8")) as { gateway?: { url?: string; token?: string } };
      if (parsed?.gateway?.url && parsed?.gateway?.token) {
        return { url: parsed.gateway.url, token: parsed.gateway.token };
      }
    } catch {
      // the mcpServerSpecs pass already warned about bad JSON
    }
  }
  return null;
}

/**
 * Contracts to enforce: personal `~/.secondaxis/contracts.json` plus the
 * project's `.secondaxis/contracts.json` ({ "contracts": [ ... ] }). Both
 * apply — a project cannot silently drop a personal contract, so the merge
 * appends rather than overrides.
 */
/**
 * Pattern policy for this workspace: `policy.json` maps tool globs to input
 * globs to allow | ask | deny | route-to-owner. Personal rules first, project
 * rules override on the same (tool, pattern) pair — and at an org server the
 * org book merges above both. Example:
 *
 *   { "mcp__gmail__send_email": { "*": "ask" }, "bash": { "rm *": "deny" } }
 */
export function policyFor(workspaceDir: string): PolicyMap {
  const read = (path: string): PolicyMap => {
    if (!existsSync(path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as PolicyMap | { patterns?: PolicyMap };
      // Accept both a raw map and the { patterns } wrapper org policy uses.
      return "patterns" in parsed && parsed.patterns !== undefined ? (parsed.patterns as PolicyMap) : (parsed as PolicyMap);
    } catch {
      return {};
    }
  };
  return mergePolicy(read(join(dataDir(), "policy.json")), read(join(workspaceDir, ".secondaxis", "policy.json")));
}

/**
 * Append one contract to the PROJECT book — contract_bind's persistence.
 * Append-only like the book itself: an id already present is refused, and a
 * corrupt file is an error to surface, never something to overwrite.
 */
export function appendProjectContract(workspaceDir: string, contract: Contract): void {
  const dir = join(workspaceDir, ".secondaxis");
  const path = join(dir, "contracts.json");
  let parsed: { contracts?: Contract[] } = {};
  if (existsSync(path)) {
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as { contracts?: Contract[] };
    } catch (e) {
      throw new Error(`${path} is not valid JSON (${e instanceof Error ? e.message : e}) — fix it before binding`);
    }
  }
  const contracts = parsed.contracts ?? [];
  if (contracts.some((c) => c.id === contract.id)) {
    throw new Error(`contract '${contract.id}' already exists in ${path}`);
  }
  contracts.push(contract);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...parsed, contracts }, null, 2)}\n`);
}

/**
 * Remove one contract from the PROJECT book — contract_unbind's persistence.
 * Only the project file is touchable: a contract that lives in the personal
 * or org book (or arrived via a profile merge) is owned elsewhere and throws.
 */
export function removeProjectContract(workspaceDir: string, id: string): Contract {
  const path = join(workspaceDir, ".secondaxis", "contracts.json");
  if (!existsSync(path)) throw new Error(`no project contract book at ${path}`);
  let parsed: { contracts?: Contract[] };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as { contracts?: Contract[] };
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${e instanceof Error ? e.message : e}) — fix it before unbinding`);
  }
  const contracts = parsed.contracts ?? [];
  const at = contracts.findIndex((c) => c.id === id);
  if (at === -1) {
    throw new Error(`contract '${id}' is not in the project book — if it comes from the personal or org book, it must be removed there, by a human`);
  }
  const [removed] = contracts.splice(at, 1);
  writeFileSync(path, `${JSON.stringify({ ...parsed, contracts }, null, 2)}\n`);
  return removed!;
}

export function contractsFor(workspaceDir: string): Contract[] {
  const read = (path: string): Contract[] => {
    if (!existsSync(path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { contracts?: Contract[] };
      return parsed?.contracts ?? [];
    } catch {
      console.error(`warning: ${path} is not valid JSON — ignoring it`);
      return [];
    }
  };
  return [...read(join(dataDir(), "contracts.json")), ...read(join(workspaceDir, ".secondaxis", "contracts.json"))];
}

/** The Exa key, if there is one. EXA_API_KEY is the conventional name, so
 *  honour it alongside the SECONDAXIS_-prefixed form and the stored config. */
export function exaApiKey(): string | undefined {
  return process.env.EXA_API_KEY ?? env("EXA_API_KEY") ?? readConfig()?.exaApiKey;
}

/** `secondaxis config show` — what is in effect and where it came from. */
export function showConfig(): void {
  const stored = readConfig();
  const config = merged(stored);
  const source = (name: string, value: string | undefined) =>
    value === undefined
      ? ui.paint("unset", ui.c.gray)
      : env(name) !== undefined
        ? `${value} ${ui.paint("(env)", ui.c.gray)}`
        : `${value} ${ui.paint("(config)", ui.c.gray)}`;

  console.log(
    ui.banner("config", stored ? "" : "no config file yet", [
      { label: "file", value: configPath().replace(homedir(), "~") },
      { label: "provider", value: source("PROVIDER", config.provider) },
      { label: "model", value: source("MODEL", config.model) },
      { label: "base url", value: source("BASE_URL", config.baseUrl) },
      {
        label: "web search",
        value: exaApiKey() ? ui.paint("exa configured", ui.c.gray) : ui.paint("off (no Exa key)", ui.c.gray),
      },
      {
        label: "api key",
        value: config.apiKey
          ? `${ui.paint(`${"•".repeat(8)}${config.apiKey.slice(-4)}`, ui.c.gray)} ${ui.paint(env("API_KEY") !== undefined ? "(env)" : "(config)", ui.c.gray)}`
          : ui.paint("unset", ui.c.gray),
      },
    ]),
  );
  const gaps = missing(config);
  console.log(
    gaps.length === 0
      ? ui.metaLine(ui.symbols.ok, "ready", ui.c.green)
      : ui.metaLine(ui.symbols.error, `missing: ${gaps.join(", ")} — run \`${CLI} config\``, ui.c.yellow),
  );
}
