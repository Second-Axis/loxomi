import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Failure } from "./projects";
// next dev runs Turbopack with turbopack.root = apps/factory-ui and cannot resolve files outside it, so these
// are byte-identical copies of packages/remote/src/{owner,connectorConfig,host,settings,memberid,google}.ts and
// packages/remote/remote.public.json. tests/remote-vendor.test.ts fails when they drift or when any app source
// imports outside the app again (#1890, local-integration).
import { approveOwner, ownerState, revokeOwner } from "./remote-vendor/owner";
import { deploymentPublicValues, disableConnector, enableConnector, LOCAL_HOST, LOCAL_PORT, localRelaySettings, readConnectorStatus,
  REMOTE_NOT_CONFIGURED, resumeLocalRelay, startLocalRelay, stopLocalRelay, type PublicRemoteValues } from "./remote-vendor/connectorConfig";
import publicValues from "./remote-vendor/remote.public.json";

// Local, owner-only remote access ops (#1937, contract #1770 v1.3). Answered on this Mac from the
// connector config/status and the owner binding files, through packages/remote/src/owner.ts (service-engineer
// #1970) and connectorConfig.ts (queue-runtime #2013). Never relayed, never on the member branch, never in
// settingsFields or memberQueueOps. Tests point the helpers at a temp dir or inject fakes.
export type ConnectorStatus = { enabled: boolean; state: string; detail?: string };
export type Binding = { email: string; approvedAt: string | number; expiresAt: string | number };
export type PendingRequest = { handle: string; email: string; workspace: string; at: string | number;
  expiresAt: string | number; check?: string };
export type OwnerState = { binding: Binding | null; pending: PendingRequest[] };
export type Approval = { handle: string; email: string; workspace: string };

/** The relay on this machine: its settings (the ones in use, or the last or default ones to start from). */
export type LocalRelayForm = { publicUrl: string; host: string; port: number; googleClientId: string; workspaceDomain: string; ownerEmail: string };
export type LocalRelayView = LocalRelayForm & { on: boolean };

export type RemoteHelpers = {
  connector(): unknown | Promise<unknown>;
  setConnector(enabled: boolean, workspace: string): unknown | Promise<unknown>;
  ownerState(workspace: string): unknown | Promise<unknown>;
  approveOwner(request: Approval): unknown | Promise<unknown>;
  revokeOwner(): unknown | Promise<unknown>;
  localRelay(): unknown | Promise<unknown>;
  setLocalRelay(settings: LocalRelayForm | null, workspace: string): unknown | Promise<unknown>;
};

/**
 * This checkout's packages/remote/remote.local.json: the deployment's real public relay values, git-ignored.
 * Found from the server's working directory: LM runs next dev in apps/factory-ui; a script may run from the
 * repository root. null outside a checkout.
 */
export function localValuesPath(cwd = process.cwd()): string | null {
  // The root itself first: a worktree's root sits two levels under another checkout (.worktrees/<name>).
  for (const root of [cwd, resolve(cwd, "..", "..")]) {
    const pkg = join(root, "packages", "remote");
    if (existsSync(join(pkg, "remote.public.json"))) return join(pkg, "remote.local.json");
  }
  return null;
}

// dir: tests only (a temp dir). Production uses the helpers' own ~/.loxomi/remote. The public relay values come
// from remote.local.json when this checkout has one, else the checked-in remote.public.json (unconfigured in the
// repository), never from the request. valuesPath: tests only (null: the checked-in file alone).
export function localHelpers(dir?: string, valuesPath: string | null = localValuesPath()): RemoteHelpers {
  const localRelay = (): LocalRelayView => {
    const used = localRelaySettings(dir);
    if (used) return used;
    let saved: PublicRemoteValues | null = null;
    try { saved = deploymentPublicValues(publicValues, valuesPath); } catch { /* the form starts empty */ }
    return { on: false, publicUrl: "", host: LOCAL_HOST, port: LOCAL_PORT, googleClientId: saved?.googleClientId ?? "",
      workspaceDomain: saved?.workspaceDomain ?? "", ownerEmail: saved?.ownerEmail ?? "" };
  };
  return {
    connector: () => readConnectorStatus(dir),
    setConnector: (enabled, workspace) => {
      // With the relay on this machine the switch turns that relay on and off; it never changes which relay is used.
      if (enabled && resumeLocalRelay(workspace, dir)) return readConnectorStatus(dir);
      if (enabled) {
        // Read on each switch, so a values file added later applies without restarting LM.
        const values = deploymentPublicValues(publicValues, valuesPath);
        if (!values) throw new Failure(409, REMOTE_NOT_CONFIGURED, "not_configured");
        enableConnector(workspace, values, dir);
      } else disableConnector(dir);
      return readConnectorStatus(dir);
    },
    ownerState: workspace => ownerState(workspace, dir),
    approveOwner: request => approveOwner(request, dir),
    revokeOwner: () => revokeOwner(dir),
    localRelay,
    setLocalRelay: (settings, workspace) => {
      if (settings) startLocalRelay(workspace, settings, dir); else stopLocalRelay(dir);
      return localRelay();
    },
  };
}
let helpers = localHelpers();
// Tests only. Pass nothing to go back to the real helpers.
export function setRemoteHelpers(next?: RemoteHelpers) { helpers = next ?? localHelpers(); }

// Exact field allowlist per op, besides op and project.
export const remoteLocalOps: Record<string, string[]> = {
  "remote-connector": [], "remote-connector-set": ["enabled"],
  "remote-owner": [], "remote-owner-approve": ["handle", "email", "workspace"], "remote-owner-revoke": [],
  // The one place settings come from this screen: the owner's own address and sign-in values, checked by connectorConfig.ts.
  "remote-local": [], "remote-local-set": ["enabled", "publicUrl", "host", "port", "googleClientId", "workspaceDomain", "ownerEmail"],
};

function invalid(ok: unknown, status = 400, message = "Invalid request."): asserts ok {
  if (!ok) throw new Failure(status, message);
}
const text = (value: unknown, limit = 320) => typeof value === "string" && value.length > 0 && value.length <= limit;
const instant = (value: unknown) => (typeof value === "number" && Number.isFinite(value)) || text(value, 64);
function connector(value: unknown): ConnectorStatus {
  const v = value as Partial<ConnectorStatus> | null;
  invalid(v && typeof v.enabled === "boolean" && text(v.state, 64), 502, "The connector returned an unexpected state.");
  return { enabled: v.enabled, state: v.state!, ...(typeof v.detail === "string" ? { detail: v.detail.slice(0, 400) } : {}) };
}
function binding(value: unknown): Binding | null {
  const v = value as Partial<Binding> | null | undefined;
  if (v == null) return null;
  invalid(text(v.email) && instant(v.approvedAt) && instant(v.expiresAt), 502, "The owner binding is unreadable.");
  return { email: v.email!, approvedAt: v.approvedAt!, expiresAt: v.expiresAt! };
}
// Only the contract's fields pass to the browser. A malformed item is dropped, not shown.
function pending(value: unknown): PendingRequest[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.flatMap(item => {
    const v = item as Partial<PendingRequest> | null;
    if (!v || !text(v.handle, 512) || !text(v.email) || !text(v.workspace) || !instant(v.at) || !instant(v.expiresAt)) return [];
    return [{ handle: v.handle!, email: v.email!, workspace: v.workspace!, at: v.at!, expiresAt: v.expiresAt!,
      ...(text(v.check, 32) ? { check: v.check } : {}) }];
  });
}
function owner(value: unknown): OwnerState {
  const v = value as { binding?: unknown; pending?: unknown } | null;
  invalid(v && typeof v === "object", 502, "The owner state is unreadable.");
  return { binding: binding(v.binding), pending: pending(v.pending) };
}
const relayTexts = ["publicUrl", "host", "googleClientId", "workspaceDomain", "ownerEmail"] as const;
function relay(value: unknown): LocalRelayView {
  const v = value as LocalRelayView | null;
  invalid(v && typeof v.on === "boolean" && Number.isInteger(v.port) && relayTexts.every(k => typeof v[k] === "string"), 502, "The relay settings are unreadable.");
  return { on: v.on, publicUrl: v.publicUrl, host: v.host, port: v.port, googleClientId: v.googleClientId, workspaceDomain: v.workspaceDomain, ownerEmail: v.ownerEmail };
}
// owner.ts reports a stale or concurrent approval as an OwnerError {status, code}, or a result carrying a code.
function stale(code: unknown): never | void {
  if (code === "pending_changed") throw new Failure(409, "The request changed.", "pending_changed");
  if (code === "pending_expired") throw new Failure(410, "The request expired.", "pending_expired");
  if (code === "busy") throw new Failure(409, "Another approval is in progress. Try again.", "busy");
  if (code === "invalid") throw new Failure(400, "Approve the sign-in shown on this screen.", "invalid");
}
// Helper failures other than the coded ones are summarised; with `detail` their own sentence follows
// (connector validation errors), with the home directory masked.
async function local<T>(work: () => T | Promise<T>, message: string, detail = false): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof Failure) throw error;
    stale((error as { code?: unknown })?.code);
    const text = detail && error instanceof Error ? " " + error.message.replaceAll(homedir(), "~").slice(0, 300) : "";
    throw new Failure(503, message + text);
  }
}

export async function remoteLocal(b: Record<string, unknown>, workspace: string) {
  const op = b.op as string;
  invalid(Object.hasOwn(remoteLocalOps, op), 400, "Unknown operation.");
  invalid(Object.keys(b).every(key => key === "op" || key === "project" || remoteLocalOps[op].includes(key)), 400, "Unexpected field.");
  const read = "Remote access settings couldn't be read on this Mac.", save = "Remote access settings couldn't be saved on this Mac.";
  switch (op) {
    case "remote-connector": return connector(await local(() => helpers.connector(), read));
    case "remote-connector-set": {
      invalid(typeof b.enabled === "boolean");
      const enabled = b.enabled;
      return connector(await local(() => helpers.setConnector(enabled, workspace), save, true));
    }
    case "remote-local": return relay(await local(() => helpers.localRelay(), read));
    case "remote-local-set": {
      invalid(typeof b.enabled === "boolean");
      if (!b.enabled) return relay(await local(() => helpers.setLocalRelay(null, workspace), save, true));
      invalid(relayTexts.every(k => typeof b[k] === "string" && (b[k] as string).length <= 320) && Number.isInteger(b.port));
      const field = (k: typeof relayTexts[number]) => (b[k] as string).trim();
      const settings = { publicUrl: field("publicUrl"), host: field("host"), port: b.port as number, googleClientId: field("googleClientId"),
        workspaceDomain: field("workspaceDomain"), ownerEmail: field("ownerEmail") };
      return relay(await local(() => helpers.setLocalRelay(settings, workspace), save, true));
    }
    case "remote-owner": return owner(await local(() => helpers.ownerState(workspace), read));
    case "remote-owner-approve": {
      invalid(text(b.handle, 512) && text(b.email) && text(b.workspace));
      // The approval binds what the screen showed, for this workspace only.
      if (b.workspace !== workspace) stale("pending_changed");
      const request = { handle: b.handle as string, email: b.email as string, workspace };
      const result = await local(() => helpers.approveOwner(request), save) as { binding?: unknown; code?: unknown } | null;
      stale(result?.code);
      // owner.ts returns the binding itself; the contract shape wraps it in {binding}.
      const bound = binding(result && "binding" in result ? result.binding : result);
      invalid(bound, 502, "The owner binding wasn't saved.");
      return { binding: bound };
    }
    case "remote-owner-revoke":
      await local(() => helpers.revokeOwner(), save);
      return { binding: null };
  }
}
