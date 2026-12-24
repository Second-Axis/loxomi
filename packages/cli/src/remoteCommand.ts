// `lm remote local start|stop|status`: remote access with the relay and the page on this machine,
// behind any https front the owner runs (docs/REMOTE-HOSTING.md). The command only writes
// connector.json, as the Settings switch does; the LM host that supervises the connector picks
// it up within seconds and runs the relay (remoteConnector.ts).
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { deploymentPublicValues, LOCAL_HOST, LOCAL_PORT, localRelaySettings, nativeClientFile, readConnectorConfig, readConnectorStatus, startLocalRelay, stopLocalRelay,
  type ConnectorStatusView } from "../../remote/src/connectorConfig";
import { remoteDir } from "../../remote/src/host";
import { ownerState } from "../../remote/src/owner";
import { probeRemote, type Probe } from "../../remote/src/probes";
import { workspaceId } from "./agentStore";
import { CLI } from "./commandName";

export const usage = (cli = CLI) => [
  `${cli} remote local start --url https://HOST [--port ${LOCAL_PORT}] [--host ${LOCAL_HOST}] [--google-client-id ID]`,
  "                         [--domain DOMAIN | --owner EMAIL] [--google-mac-client FILE] [--project DIR]",
  "  Runs the relay and the page on this machine. --url is the public https address that your own reverse",
  "  proxy or tunnel forwards to the port. --domain admits one Google Workspace domain; --owner admits that",
  "  Google account and your Factory teammates instead. --google-mac-client takes the JSON file of a Google",
  "  client of type Desktop app, so that teammates can join from LM.app. Later starts reuse what you leave out.",
  `${cli} remote local status [--json]   The port to forward, the Google origin to add, and checks through the public address`,
  `${cli} remote local stop              Stops it and goes back to the remote access settings from before, if there were any`,
].join("\n");

const VALUED = ["--url", "--port", "--host", "--google-client-id", "--google-mac-client", "--domain", "--owner", "--project"];
class Usage extends Error {}
function flags(args: string[], valued: string[]) {
  const values: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!, eq = a.indexOf("="), name = eq > 0 ? a.slice(0, eq) : a;
    if (a === "--json") json = true;
    else if (valued.includes(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (!v) throw new Usage("Missing value for " + name);
      values[name.slice(2)] = v;
    } else throw new Usage("Unknown option " + a);
  }
  return { json, values };
}

export interface RemoteCommandDeps {
  dir?: string;
  cwd?: string;
  /** This checkout's packages/remote, for remote.local.json and the committed values. */
  valuesDir?: string;
  out?: (line: string) => void;
  transport?: typeof fetch;
  /** How long start waits for the LM host to bring the relay up. */
  waitMs?: number;
  alive?: (pid: number) => boolean;
}

/** Google client id and domain this copy of LM already has, from packages/remote/remote.local.json. */
function savedValues(dir: string) {
  try {
    const committed = JSON.parse(readFileSync(join(dir, "remote.public.json"), "utf8"));
    return deploymentPublicValues(committed, join(dir, "remote.local.json"));
  } catch { return null; }
}

export async function remoteCommand(args: string[], deps: RemoteCommandDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const [scope, action = "status", ...rest] = args;
  if (scope !== "local" || !["start", "stop", "status"].includes(action)) {
    out(usage());
    return scope === "--help" || scope === "help" || action === "--help" ? 0 : 1;
  }
  const dir = deps.dir ?? remoteDir();
  try {
    if (action === "start") return await start(flags(rest, VALUED).values, dir, deps, out);
    const { json } = flags(rest, []);
    if (action === "stop") return stop(dir, out);
    return await status(dir, deps, out, json);
  } catch (e) {
    out((e as Error).message + (e instanceof Usage ? "\n" + usage() : ""));
    return 1;
  }
}

function macClient(file: string) {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { throw new Error("Can't read " + file); }
  return nativeClientFile(text);
}

async function start(v: Record<string, string>, dir: string, deps: RemoteCommandDeps, out: (l: string) => void): Promise<number> {
  const last = localRelaySettings(dir), saved = savedValues(deps.valuesDir ?? join(import.meta.dir, "../../remote"));
  const publicUrl = v.url ?? last?.publicUrl;
  if (!publicUrl) throw new Usage("Give the public https address your reverse proxy or tunnel serves: --url https://HOST");
  const googleClientId = v["google-client-id"] ?? last?.googleClientId ?? saved?.googleClientId;
  if (!googleClientId) throw new Usage("Give your Google OAuth web client ID: --google-client-id ID.apps.googleusercontent.com");
  if (v.domain && v.owner) throw new Usage("Use --domain or --owner, not both.");
  // An option given now wins over both saved ones; --owner means no domain.
  const domain = v.domain ?? (v.owner ? "" : last ? last.workspaceDomain : saved?.workspaceDomain ?? "");
  const bound = () => { try { return ownerState(undefined, dir).binding?.email; } catch { return undefined; } };
  const ownerEmail = domain ? undefined : v.owner ?? (last?.ownerEmail || saved?.ownerEmail || bound());
  if (!domain && !ownerEmail) throw new Usage("Say who may sign in: --owner you@example.com (your Google account), or --domain for a Google Workspace domain.");
  const port = v.port === undefined ? last?.port ?? LOCAL_PORT : Number(v.port);
  const project = resolve(v.project ?? deps.cwd ?? process.cwd());
  if (!existsSync(project)) throw new Error("No such project: " + project);

  // The file's two values are never printed: only the file is named.
  const mac = v["google-mac-client"] === undefined ? {} : macClient(resolve(deps.cwd ?? process.cwd(), v["google-mac-client"]));

  const before = JSON.stringify(readConnectorConfig(dir)), from = Date.now();
  const config = startLocalRelay(workspaceId(project), { publicUrl, googleClientId, ...mac, workspaceDomain: domain, ...(ownerEmail ? { ownerEmail } : {}), port, host: v.host ?? last?.host ?? LOCAL_HOST }, dir);
  out(`Remote access for ${basename(project)} is set to the relay on this machine. Waiting for LM to start it.`);
  const state = await settled(dir, deps, JSON.stringify(config) === before ? 0 : from);
  if (state.state !== "connected") {
    out(problem(state));
    out(`The settings are saved. Check again with: ${CLI} remote local status`);
    return 1;
  }
  out("");
  return status(dir, deps, out, false);
}

/** Waits for the supervising LM to act on settings written at `from`. */
async function settled(dir: string, deps: RemoteCommandDeps, from: number): Promise<ConnectorStatusView> {
  const waitMs = deps.waitMs ?? 45_000, end = Date.now() + waitMs;
  // LM looks at the settings every 5 s, and writes no status before remote access is first turned on.
  const noticed = Date.now() + Math.min(waitMs, 12_000);
  for (;;) {
    const s = readConnectorStatus(dir, deps.alive ? { alive: deps.alive } : {});
    // No since: nothing supervises the connector. A state from before the change is the old relay's.
    const fresh = s.since ? Date.parse(s.since) >= from : Date.now() >= noticed;
    if ((fresh && ["connected", "error", "locked", "replaced", "off"].includes(s.state)) || Date.now() >= end) return s;
    await Bun.sleep(250);
  }
}
const problem = (s: ConnectorStatusView) => s.state === "off" && s.enabled ? `${s.detail} Start it with: ${CLI} agents start`
  : s.state === "error" && /relayUrl must be wss|bad workspaceDomain$/.test(s.detail) ? "The LM host that runs remote access is older than this version. Restart that host, then check again."
  : s.detail;

function stop(dir: string, out: (l: string) => void): number {
  const current = readConnectorConfig(dir);
  if (!current?.local) { out("The relay on this machine isn't in use. Nothing changed."); return 0; }
  const now = stopLocalRelay(dir);
  out(now && !now.local ? `Stopped the relay on this machine. Back to ${now.relayUrl}, remote access ${now.enabled ? "on" : "off"}, as before.`
    : "Stopped the relay on this machine. Remote access is off.");
  return 0;
}

export interface LocalStatus {
  on: boolean; state: string; detail: string; publicUrl: string; forwardTo: string; googleOrigin: string; signIn: string;
  relayHere: boolean; probes: Probe[]; ok: boolean;
}
export async function localStatus(dir: string, deps: RemoteCommandDeps = {}): Promise<LocalStatus | null> {
  const s = localRelaySettings(dir);
  if (!s) return null;
  const live = readConnectorStatus(dir, deps.alive ? { alive: deps.alive } : {});
  const send = deps.transport ?? fetch;
  const relayHere = s.on && await send(`http://127.0.0.1:${s.port}/healthz`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false);
  const probes = s.on ? await probeRemote({ page: s.publicUrl, ...(deps.transport ? { transport: deps.transport } : {}) }) : [];
  const everywhere = s.host === "0.0.0.0" || s.host === "::";
  return {
    on: s.on, state: s.on ? live.state : "off", detail: s.on ? problem(live) : "The relay on this machine is off.",
    publicUrl: s.publicUrl, googleOrigin: s.publicUrl,
    forwardTo: `http://${everywhere ? "127.0.0.1" : s.host.includes(":") ? `[${s.host}]` : s.host}:${s.port}`,
    signIn: s.workspaceDomain ? `Google accounts of ${s.workspaceDomain}` : `${s.ownerEmail} and your Factory teammates`,
    relayHere, probes, ok: s.on && live.state === "connected" && probes.every(p => p.ok),
  };
}

async function status(dir: string, deps: RemoteCommandDeps, out: (l: string) => void, json: boolean): Promise<number> {
  const s = await localStatus(dir, deps);
  if (json) { out(JSON.stringify(s ?? { on: false }, null, 2)); return !s || !s.on || s.ok ? 0 : 1; }
  if (!s) { out(`The relay on this machine isn't set up. Start it with:\n${usage()}`); return 0; }
  const row = (label: string, text: string) => out("  " + label.padEnd(16) + text);
  out("Remote access on this machine");
  row("State", `${s.state}. ${s.detail}`);
  row("Address", s.publicUrl);
  row("Forward it to", s.forwardTo + (s.on ? s.relayHere ? "   (the relay answers there)" : "   (nothing answers there yet)" : ""));
  row("Google origin", s.googleOrigin + "   (Authorized JavaScript origins of your OAuth web client)");
  row("Who can sign in", s.signIn);
  if (!s.on) return 0;
  out("");
  out("  Checks through " + s.publicUrl);
  for (const p of s.probes) out(`  ${p.ok ? "ok  " : "FAIL"} ${p.name.padEnd(15)} ${p.got}${p.ok ? "" : `   (expected ${p.want})`}`);
  if (s.relayHere && s.probes.every(p => !p.ok)) out(`\n  The relay is up here, but ${s.publicUrl} doesn't reach it. Point your reverse proxy or tunnel at ${s.forwardTo}.`);
  return s.ok ? 0 : 1;
}
