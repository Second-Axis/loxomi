import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine } from "@secondaxis/core";
import { atomicFile, childEnv, privateDir } from "./accounts";

// What each engine on this host says it can run, read from the engine itself, so a Claude Code or Codex
// update brings its new models with no Loxomi change. Neither probe signs in or calls a model: each runs the
// CLI in an empty temporary home and asks only for its model list (Claude Code's `initialize` control
// request, Codex app-server's `model/list`). Results are cached per host and read again when the CLI binary
// changes or the cache is a day old. Callers keep a static list for when a probe fails.
export type Discovered = { provider: Engine; id: string; name: string; default?: true };
type Entry = { binary: string; stamp: string; checkedAt: string; models: Discovered[] };
type Cache = { version: 1; claude?: Entry; codex?: Entry };
export type Probe = (binary: string) => Promise<Discovered[]>;

const ID = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const DAY = 24 * 60 * 60 * 1000;
const FILE = "model-catalog.json";

let loaded: Cache | undefined;

/** The engines' own lists as last read on this host. Nothing until loadCatalog or refreshCatalog ran. */
export function discovered(provider: Engine): Discovered[] | undefined {
  return loaded?.[provider]?.models;
}

/** Use an earlier probe's results without running one. A missing or unreadable cache leaves the static list. */
export function loadCatalog(root = join(homedir(), ".loxomi")) {
  try {
    const data = JSON.parse(readFileSync(join(root, FILE), "utf8")) as Cache;
    loaded = data?.version === 1 ? { version: 1, ...valid("claude", data.claude), ...valid("codex", data.codex) } : undefined;
  } catch {
    loaded = undefined;
  }
}

/** Tests and the host's own refresh. Undefined forgets every result. */
export function useCatalog(cache?: { claude?: Discovered[]; codex?: Discovered[] }) {
  const entry = (models?: Discovered[]) => models && { binary: "", stamp: "", checkedAt: new Date().toISOString(), models };
  loaded = cache && { version: 1, ...(cache.claude ? { claude: entry(cache.claude)! } : {}), ...(cache.codex ? { codex: entry(cache.codex)! } : {}) };
}

function valid(provider: Engine, entry?: Entry) {
  if (!entry || !Array.isArray(entry.models) || typeof entry.stamp !== "string") return {};
  const models = entry.models.filter((m) => m?.provider === provider && typeof m.id === "string" && ID.test(m.id) &&
    typeof m.name === "string" && m.name.length > 0 && m.name.length <= 80);
  return models.length ? { [provider]: { ...entry, models } } : {};
}

// A CLI is the same one while its resolved file, size and modification time are. `claude update` moves the
// symlink to a new version, so the next start probes again.
function stamp(binary: string) {
  const path = binary.includes("/") ? binary : Bun.which(binary);
  if (!path || !existsSync(path)) return undefined;
  const real = realpathSync(path);
  const info = statSync(real);
  return { path: real, stamp: real + ":" + info.size + ":" + Math.floor(info.mtimeMs) };
}

/** Probe each engine whose cached list is missing, a day old or from another binary. A failed probe drops
 *  that engine's list unless the cache came from the same binary, so the caller falls back to its static
 *  list rather than offering what an older CLI reported. */
export async function refreshCatalog(
  root: string,
  binaries: Partial<Record<Engine, string>>,
  probes: Record<Engine, Probe> = { claude: probeClaude, codex: probeCodex },
  now = Date.now(),
) {
  loadCatalog(root);
  const next: Cache = { version: 1, ...(loaded?.claude ? { claude: loaded.claude } : {}), ...(loaded?.codex ? { codex: loaded.codex } : {}) };
  for (const provider of ["claude", "codex"] as const) {
    const binary = binaries[provider];
    const found = binary ? stamp(binary) : undefined;
    const prior = next[provider];
    if (!found) { delete next[provider]; continue; }
    if (prior && prior.stamp === found.stamp && now - Date.parse(prior.checkedAt) < DAY) continue;
    try {
      const models = (await probes[provider](found.path)).filter((m) => m.provider === provider && ID.test(m.id));
      if (!models.length) throw new Error("empty list");
      next[provider] = { binary: found.path, stamp: found.stamp, checkedAt: new Date(now).toISOString(), models };
    } catch {
      if (prior?.stamp !== found.stamp) delete next[provider];
    }
  }
  loaded = next;
  try {
    atomicFile(join(privateDir(root), FILE), next);
  } catch { /* A read-only home keeps the list for this process only. */ }
  return next;
}

/** The family and version in a Claude model ID: claude-opus-5-6 is opus 5.6. A dated snapshot has the same version. */
export function claudeVersion(id: string) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  return m ? { family: m[1]!, major: Number(m[2]), minor: Number(m[3] ?? 0) } : undefined;
}

/** "Claude Opus 5.6" from claude-opus-5-6 (a dated snapshot drops its date). Otherwise the head of Claude Code's
 *  own description ("Opus 5.6 · …"), or the ID itself. */
export function claudeName(id: string, description = "") {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (m) return "Claude " + m[1]![0]!.toUpperCase() + m[1]!.slice(1) + " " + m[2] + (m[3] ? "." + m[3] : "");
  const head = /^([A-Z][a-z]+ \d+(?:\.\d+)?)\b/.exec(description)?.[1];
  return head ? "Claude " + head : id;
}

/** Claude Code's model rows, one per model it resolves to. An alias row ("opus", "default") counts as the model
 *  in its resolvedModel. A row without one is used only when its value is already a model ID. */
export function claudeModels(rows: unknown): Discovered[] {
  const out = new Map<string, Discovered>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const r = row as { value?: unknown; resolvedModel?: unknown; description?: unknown };
    const id = typeof r.resolvedModel === "string" ? r.resolvedModel
      : typeof r.value === "string" && r.value.startsWith("claude-") ? r.value : undefined;
    if (!id || !ID.test(id) || !id.startsWith("claude-")) continue;
    const item = out.get(id) ?? { provider: "claude" as const, id, name: claudeName(id, typeof r.description === "string" ? r.description : "") };
    if (r.value === "default") item.default = true;
    out.set(id, item);
  }
  return [...out.values()];
}

/** Codex's model/list entries it shows in its own picker, under its display names. An entry Codex marks with an
 *  `upgrade` (a newer model replaces it, e.g. gpt-5.5 → gpt-6-sol) is left out. */
export function codexModels(rows: unknown): Discovered[] {
  const out = new Map<string, Discovered>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const r = row as { model?: unknown; displayName?: unknown; hidden?: unknown; isDefault?: unknown; upgrade?: unknown };
    if (typeof r.model !== "string" || !ID.test(r.model) || r.hidden === true || out.has(r.model)) continue;
    if (typeof r.upgrade === "string" && r.upgrade && r.isDefault !== true) continue;
    const name = typeof r.displayName === "string" && r.displayName.trim() ? r.displayName.trim().slice(0, 80) : r.model;
    out.set(r.model, { provider: "codex", id: r.model, name, ...(r.isDefault === true ? { default: true as const } : {}) });
  }
  return [...out.values()];
}

// Run a JSON-lines CLI in an empty home, write the first request and read until `done` returns a value.
async function exchange<T>(argv: string[], env: (home: string) => Record<string, string>, first: unknown[],
  reply: (message: Record<string, unknown>, send: (value: unknown) => void) => T | undefined, timeout = 20_000): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "loxomi-models-"));
  const proc = Bun.spawn(argv, { cwd: home, env: { ...childEnv(), HOME: home, ...env(home) }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), timeout);
  const send = (value: unknown) => { proc.stdin.write(JSON.stringify(value) + "\n"); proc.stdin.flush(); };
  try {
    for (const value of first) send(value);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        let message: Record<string, unknown>;
        try { message = JSON.parse(line); } catch { continue; }
        const done = reply(message, send);
        if (done !== undefined) return done;
      }
    }
    throw new Error("The CLI ended without a model list.");
  } finally {
    clearTimeout(timer);
    try { proc.kill(); } catch { /* already gone */ }
    rmSync(home, { recursive: true, force: true });
  }
}

/** Claude Code's own list: the `initialize` control request, with no prompt, account or settings. */
export const probeClaude: Probe = (binary) => exchange(
  [binary, "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"],
  (home) => ({ CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
  [{ type: "control_request", request_id: "loxomi-models", request: { subtype: "initialize" } }],
  (m) => {
    const response = m.type === "control_response" ? m.response as { request_id?: string; subtype?: string; response?: { models?: unknown } } : undefined;
    if (response?.request_id !== "loxomi-models") return;
    if (response.subtype !== "success") throw new Error("Claude Code refused initialize.");
    return claudeModels(response.response?.models);
  });

/** Codex's own list: app-server `model/list` with an empty CODEX_HOME, so no account is read. */
export const probeCodex: Probe = (binary) => exchange(
  [binary, "app-server"],
  (home) => {
    mkdirSync(join(home, "codex"), { recursive: true });
    return { CODEX_HOME: join(home, "codex") };
  },
  [{ id: 1, method: "initialize", params: { clientInfo: { name: "loxomi", title: "Loxomi", version: "1.0" }, capabilities: { experimentalApi: true } } }],
  (m, send) => {
    if (m.id === 1 && m.result) {
      send({ method: "initialized" });
      send({ id: 2, method: "model/list", params: { limit: 100 } });
    } else if (m.id === 1 || m.id === 2) {
      if (m.error) throw new Error("Codex refused model/list.");
      if (m.id === 2) return codexModels((m.result as { data?: unknown } | undefined)?.data);
    }
  });
