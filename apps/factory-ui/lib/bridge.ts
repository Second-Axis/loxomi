import { connection, Failure, projects, validateHost, type Host } from "./projects";
import { connection as outsideConnection, connectionFields, connectionId, connectionRoutes, connections as outsideConnections } from "./connections";
import { events, privateHeaders, type Connect } from "./events";
import { effortView, isChoice, notRunning, sessionEffortView, type EffortView } from "./effort";
import { agentActivity, agentJob, agentTextLimit, agentTextLimitText, autoSteps, efforts, fileList, hostCount, modelOptions, modelValue, rights, imageLimit, imageTypes, imagesNeedText, memberTurns, presentList, sessionRow, type Approval, type AttachmentCapability, type FileAttachment, type Question, type Session, type Worker } from "./protocol";
import { memberQueueOps, queue, queueOps, type MemberScope } from "./tasks-bridge";
import { connectOps, connectProgram } from "./connect-bridge";
import { messageBoard, messageBoardOps } from "./message-board-bridge";
import { monitorOps, monitors } from "./monitors-bridge";
import { approvalOps, approvals as factoryApprovals } from "./approvals-bridge";
import { remoteLocal, remoteLocalOps } from "./remote-local";
import { account, accountUses, credential, factories, login, member as member_, memberMcp, memberMcps, memberName, principal, routes, signinCode, signinLabel, subscription, team, usageSignin, type TeamState } from "./settings";
import { memberCleared, mode, ownerSignedIn, ownerSignedOut, sessions, signedIn, signedOut, type MemberSession, type Mode, type Sessions } from "./session";
import { OPEN_HINT, ownerKeys, type OwnerKeys } from "./owner-keys";
import { agentSettingsView, validMaxAgents, type AgentSettingsReply } from "./agent-settings";
import { hostStatsView, type HostStatsReply } from "./host-stats";
import { teamProjects, teamRequest } from "./team/bridge";
import { invited } from "./team/invited";
import { join, joinOps } from "./team/join";
import { study, studyOps } from "./study";
import type { Waits } from "./pending";
import { canJoin } from "./team/store";

type Input = Record<string, unknown>;
function requireThat(ok: unknown, status = 400, message = "Invalid request."): asserts ok {
  if (!ok) throw new Failure(status, message);
}
function field(value: unknown, limit = 100000) {
  requireThat(typeof value === "string" && value.trim() && value.length <= limit);
  return value;
}
function identifier(value: unknown) {
  const id = field(value, 160);
  requireThat(/^[A-Za-z0-9_-]+$/.test(id));
  return id;
}
function record(value: unknown): Input {
  requireThat(value && typeof value === "object" && !Array.isArray(value));
  return value as Input;
}
// The one loopback address this server answers on. FACTORY_PORT moves it off 3410 for a second copy
// (the desktop app's private server, or an SSH forward that keeps the port the browser sees).
export function localPort(port = process.env.FACTORY_PORT) {
  return port && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535 ? Number(port) : 3410;
}
export const localAddress = (port = process.env.FACTORY_PORT) => "127.0.0.1:" + localPort(port);
// These headers keep other web pages out. They say nothing about who asks: any program on this computer can send them
// (task 504). session.ts mode() decides that.
async function input(req: Request) {
  const h = req.headers;
  const address = localAddress();
  requireThat(req.method === "POST" && h.get("host") === address &&
    h.get("origin") === "http://" + address && h.get("x-factory") === "1" &&
    (!h.has("sec-fetch-site") || h.get("sec-fetch-site") === "same-origin"), 403, "Local origin required.");
  requireThat(h.get("content-type") === "application/json" && req.body, 415);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.length;
    // A message's attachments may total 25 MiB decoded (#1607), about 35 MB as base64.
    if (n > 36_000_000) {
      await reader.cancel();
      throw new Failure(413, "Request too large.");
    }
    chunks.push(value);
  }
  try { return record(JSON.parse(Buffer.concat(chunks).toString())); }
  catch { throw new Failure(400, "Invalid JSON."); }
}
const agentLabel = (w: Worker) => typeof w.label === "string" && w.label.trim() ? { label: w.label.trim().slice(0, 80) } : {};
function worker(w: Worker): Worker {
  const { name, agentId, running, paused, description, queued, interrupted, failed,
    permissions, mode, intervalMinutes, access, defaultAccess } = w;
  return { name, agentId, running, paused, description, queued, interrupted, failed,
    waitingApproval: Number.isSafeInteger(w.waitingApproval) ? w.waitingApproval : undefined,
    permissions: permissions && { files: permissions.files, shell: permissions.shell, git: permissions.git },
    mode, intervalMinutes, access, defaultAccess,
    // Absent when the host reports no effort; the menu then shows the unsupported-host reason.
    effort: w.effort === undefined ? undefined : effortView(w.effort),
    // #2320, owner rows only (members never reach dispatch): each kept only when valid, otherwise absent.
    activity: agentActivity(w.activity), queuedMessages: hostCount(w.queuedMessages), queuedNotices: hostCount(w.queuedNotices),
    job: agentJob(w.job), ...agentLabel(w), ...(w.general === true ? { general: true as const } : {}),
    ...(typeof w.jobTitle === "string" && w.jobTitle.trim() ? { jobTitle: w.jobTitle.slice(0, 200), ...(w.jobOpen === true ? { jobOpen: true as const } : {}) } : {}),
    ...(w.you === true ? { you: true as const } : {}), ...(w.ended === true ? { ended: true as const } : {}),
    ...(w.shared === true ? { shared: true as const } : {}) };
}
// A teammate's agent row (task 317): who the agent is and whether it is working. The host already narrows it;
// this copies the same few fields, so nothing about settings, permissions, effort, the queue or a job's title can pass through.
function memberWorker(w: Worker) {
  const { name, agentId, description } = w;
  return { name, agentId, description, running: w.running === true, paused: w.paused === true,
    activity: agentActivity(w.activity), ...agentLabel(w), ...(w.general === true ? { general: true as const } : {}), ...(w.you === true ? { you: true as const } : {}),
    // Only what waits on this teammate (roles.ts memberAgents).
    ...(Number.isSafeInteger(w.waitingApproval) && w.waitingApproval! > 0 ? { waitingApproval: w.waitingApproval } : {}) };
}
function manage(b: Input) {
  const p = record(b.profile);
  requireThat(Object.keys(p).every(key =>
    ["name", "description", "instructions", "mode", "intervalMinutes",
      b.op === "create" ? "access" : "paused"].includes(key)));
  const name = field(p.name, 40);
  requireThat(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name));
  if (b.op === "create") requireThat(p.access === "review" || p.access === "coding");
  if (p.description !== undefined || b.op === "create") field(p.description, 400);
  if (p.instructions !== undefined || b.op === "create") field(p.instructions, 32000);
  if (p.paused !== undefined) requireThat(typeof p.paused === "boolean");
  if (p.mode !== undefined) requireThat(["interval", "on-demand", "webhook"].includes(field(p.mode)));
  if (p.intervalMinutes !== undefined) requireThat(Number.isInteger(p.intervalMinutes));
  return { action: b.op === "create" ? "create_agent" : "configure_agent", profile: p };
}
function attachments(images: unknown) {
  requireThat(Array.isArray(images) && images.length > 0 && images.length <= 4);
  return images.map(image => {
    const { mediaType, data } = record(image);
    requireThat(typeof mediaType === "string" && imageTypes.includes(mediaType)
      && typeof data === "string" && data.length > 0 && data.length <= Math.ceil(imageLimit / 3) * 4);
    const bytes = Buffer.from(data, "base64");
    requireThat(bytes.length <= imageLimit && bytes.toString("base64") === data);
    return { mediaType, data }; // lm verifies the file signature
  });
}
// A per-file refusal relays which file (#1607: by index) and the limit, never the file's name or bytes.
type Detail = { index?: number; limit?: number };
function refuse(status: number, message: string, code: string, detail: Detail = {}): never {
  throw Object.assign(new Failure(status, message, code), detail);
}
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
// GET /session/:id `attachments` (#1607). Anything malformed counts as absent: images only.
export function capability(value: unknown): AttachmentCapability | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as Record<string, unknown>, images = (v.images ?? {}) as Record<string, unknown>;
  const maxFiles = count(v.maxFiles), maxFileBytes = count(v.maxFileBytes), maxTotalBytes = count(v.maxTotalBytes);
  const max = count(images.max), maxBytes = count(images.maxBytes);
  if (v.files !== true || !maxFiles || !maxFileBytes || !maxTotalBytes || !max || !maxBytes) return;
  return { files: true, maxFiles, maxFileBytes, maxTotalBytes, images: { max, maxBytes }, ...(v.fileOnly === true ? { fileOnly: true as const } : {}),
    ...(v.imageOnly === true ? { imageOnly: true as const } : {}) };
}
// #2700: a request the connector relayed (x-loxomi-remote) arrived through the relay, which takes at most MAX_BODY
// (28 MiB, packages/remote/src/wire.ts) per request body. Its chats declare and are held to 20 MiB of attachments per
// message and per file, so the base64 body, the longest text and the envelope still fit; local requests keep the host's
// own limits. Defined here, never imported from packages/ (Turbopack root); tests/relay-budget.test.tsx checks it
// against wire.ts.
export const RELAY_FILE_BUDGET = 20 * 1024 * 1024;
export function forRelay(limits: AttachmentCapability, remote: boolean): AttachmentCapability {
  if (!remote) return limits;
  return { ...limits, maxFileBytes: Math.min(limits.maxFileBytes, RELAY_FILE_BUDGET), maxTotalBytes: Math.min(limits.maxTotalBytes, RELAY_FILE_BUDGET) };
}
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Files beside images (#1607), checked against the host's own declared limits before they leave:
// count, per-file size, the per-message total with the images, canonical base64, and a name that
// is already what the host stores (1-255 UTF-8 bytes, no control characters or path). No type
// check: any file. Nothing here logs or echoes a name or contents.
export function attachedFiles(value: unknown, limits: AttachmentCapability, imageBytes: number): FileAttachment[] {
  requireThat(Array.isArray(value) && value.length > 0);
  if (value.length > limits.maxFiles) refuse(413, "Attach up to " + limits.maxFiles + " files.", "too_many_files", { limit: limits.maxFiles });
  let total = imageBytes;
  const files = value.map((item: unknown, index) => {
    const o = item && typeof item === "object" && !Array.isArray(item) ? item as Input : undefined;
    if (!o || typeof o.name !== "string" || typeof o.mediaType !== "string" || typeof o.data !== "string")
      refuse(400, "Each file needs a name, a media type and base64 data.", "invalid_file", { index });
    const { name, mediaType, data } = o as { name: string; mediaType: string; data: string };
    if (!name || name !== name.trim() || Buffer.byteLength(name) > 255 || CONTROL.test(name) || /[/\\]/.test(name)
      || mediaType.length > 255 || CONTROL.test(mediaType))
      refuse(400, "A file's name or media type isn't valid.", "invalid_file", { index });
    if (data.length > 4 * Math.ceil(limits.maxFileBytes / 3)) refuse(413, "A file is over the size limit.", "file_too_large", { index, limit: limits.maxFileBytes });
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) refuse(400, "A file isn't valid base64.", "invalid_file", { index });
    if (bytes.length > limits.maxFileBytes) refuse(413, "A file is over the size limit.", "file_too_large", { index, limit: limits.maxFileBytes });
    total += bytes.length;
    return { name, mediaType, data };
  });
  if (total > limits.maxTotalBytes) refuse(413, "These attachments are over the per-message limit.", "total_too_large", { limit: limits.maxTotalBytes });
  return files;
}

type Transport = (url: string, init: RequestInit) => Promise<Response>;
// #1828 r44: a host request made for a relayed request carries x-loxomi-remote: 1, always that value.
const relayed = (send: Transport): Transport => (url, init) => {
  const headers = new Headers(init.headers);
  headers.set("x-loxomi-remote", "1");
  return send(url, { ...init, headers });
};
function client(host: Host, signal: AbortSignal, transport: Transport, secrets: string[] = []) {
  return async function call<T>(path: string, body?: unknown, method?: "PATCH" | "DELETE" | "PUT"): Promise<T> {
    const response = await transport(host.base + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: "Bearer " + host.token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      redirect: "error", cache: "no-store",
    });
    const raw = [host.token, ...secrets].reduce((text, secret) => text.replaceAll(secret, "[redacted]"),
      await response.text());
    if (!response.ok) {
      let reason = "lm rejected the request (" + response.status + ").", code: string | undefined;
      const fileDetail: Detail = {};
      try {
        const detail = JSON.parse(raw);
        code = typeof detail.code === "string" ? detail.code : undefined;
        if (response.status < 500 || code) reason = String(detail.error || reason).slice(0, 400);
        // #1607 per-file refusals: which file by index, and the limit.
        if (Number.isSafeInteger(detail.index) && detail.index >= 0) fileDetail.index = detail.index;
        if (Number.isSafeInteger(detail.limit) && detail.limit > 0) fileDetail.limit = detail.limit;
      } catch { /* no detail */ }
      throw Object.assign(new Failure(response.status, reason, code), fileDetail);
    }
    return JSON.parse(raw);
  };
}

// Settings and team jobs. The host derives membership and role from the bearer. The
// browser names a factory and targets. Secrets and enrollment codes pass through once.
const settingsFields: Record<string, string[]> = {
  factories: [], team: ["factory", "open", "passive"],
  capacity: ["factory", "capacity", "revision"],
  "member-set": ["factory", "member", "role", "reissue"], "member-remove": ["factory", "member", "confirm"],
  "credential-toggle": ["factory", "id", "enabled"], "credential-remove": ["factory", "id", "confirm"],
  "login-start": ["factory", "label"], "login-status": ["factory", "id"], "login-cancel": ["factory", "id"],
  "subscription-toggle": ["factory", "id", "enabled"], "subscription-remove": ["factory", "id", "confirm"],
  "subscription-refresh": ["factory", "id"],
  // Accounts (#383): the host checks the holder (refresh) or holder/admin on sub_ entries (remove).
  "account-refresh": ["factory", "id"], "account-remove": ["factory", "id", "confirm"],
  // Task 455: only the account's holder. The host checks it.
  "account-share": ["factory", "id", "shared"], "account-uses": ["factory", "id"],
  job: ["factory", "agent", "text"],
  // A teammate's own remote MCP servers (task 317). The host answers only their holder; the owner's are set on the host.
  "mcp-list": ["factory"], "mcp-add": ["factory", "name", "url", "token", "header"], "mcp-remove": ["factory", "id", "confirm"],
  // Agents outside LM (task 884). The host answers each person about their own. A new key passes through once.
  ...connectionFields,
};
function label(value: unknown) {
  const name = field(value, 40);
  requireThat(/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name) && !/^sk-/.test(name), 400,
    "Use a short label with lowercase letters, digits, dots, underscores or dashes.");
  return name;
}
function one<T>(value: T | undefined, id?: string, check = (v: T) => (v as { id?: string }).id === id) {
  requireThat(value && (!id || check(value)), 502, "The host returned an unexpected result.");
  return value;
}
// The plain-session effort read for the detail op (#727 rev 23). Only a host reply with scope "session" yields
// a view. An agent's session (409 agent_session), a denied, missing (404, also an older host) or failed read
// gives nothing, so the menu stays disabled. A plain chat is never inferred.
async function sessionEffort(api: <T>(path: string) => Promise<T>, route: string): Promise<EffortView | undefined> {
  try { return sessionEffortView((await api<{ effort?: unknown }>(route))?.effort); }
  catch { return undefined; }
}
function unsupportedRoute(error: unknown) {
  return error instanceof Failure && [404, 405, 501].includes(error.status) && !error.code;
}
const unsupported = { status:"unsupported", message:"This Factory's host does not offer team settings yet." } as const;

// Member-safe subset: Factory settings and team jobs only. Reusable by a connector with a
// member-scoped Host. Never route owner operations (dispatch) for a member.
export async function factorySettings(b: Input, host: Host, signal: AbortSignal, transport: Transport, member?: MemberSession) {
  return settings(b, host, signal, transport, member);
}
async function settings(b: Input, host: Host, signal: AbortSignal, transport: Transport, member?: MemberSession) {
  const op = b.op as string;
  requireThat(Object.keys(b).every(key => key === "op" || key === "project" || settingsFields[op].includes(key)),
    400, "Unexpected field.");
  // Settings collects one secret, the token of a teammate's own MCP server, and passes it on once.
  const api = client(host, signal, transport, op === "mcp-add" && typeof b.token === "string" && b.token.length >= 4 ? [b.token] : []);
  if (op === "factories") {
    try {
      const list = factories(await api(routes.factories));
      if (member) member.factories = list.map(f => f.id);
      return { status:"ok", factories: list };
    } catch (error) { if (unsupportedRoute(error)) return unsupported; throw error; }
  }
  const factory = identifier(b.factory);
  // A member session is bound to the Factories its bearer could list.
  if (member) requireThat(member.factories.includes(factory), 403, "This sign-in can't open that Factory.");
  const id = () => identifier(b.id);
  switch (op) {
    case "team":
      // #1867: open (the Accounts page's explicit open) and passive (every other read) are forwarded only when they
      // are boolean true. Anything else is dropped, so the host sees a plain read.
      try { return team(await api(routes.team(factory, b.open === true ? "open" : b.passive === true ? "passive" : undefined))) satisfies TeamState; }
      catch (error) {
        if (!(error instanceof Failure)) throw error;
        // factory_not_found also covers non-members, so outsiders learn nothing about the Factory.
        if (member && error.code === "factory_not_found") throw error;
        if (error.status === 403 || error.code === "factory_not_found")
          return { status:"unauthorized", message:"You don't have access to this Factory's settings." } satisfies TeamState;
        if (unsupportedRoute(error)) return unsupported satisfies TeamState;
        throw error;
      }
    case "capacity": {
      requireThat(["personal", "team", "pooled"].includes(b.capacity as string));
      requireThat(b.revision === undefined || Number.isSafeInteger(b.revision));
      const r = await api<{ settings?: { capacity?: string } }>(routes.settings(factory),
        { capacity: b.capacity, ...(b.revision === undefined ? {} : { revision: b.revision }) }, "PATCH");
      return { capacity: one(r?.settings?.capacity) };
    }
    case "member-set": {
      const who = field(b.member, 259);
      requireThat(memberName.test(who) && (b.role === "admin" || b.role === "user"), 400, "Use a member name and role.");
      requireThat(b.reissue === undefined || b.reissue === true, 400, "Unexpected field.");
      // reissue asks the host for a fresh code for an enrolled member, replacing any unused one.
      const r = await api<{ member?: unknown; enrollmentToken?: unknown }>(routes.member(factory, who),
        { role: b.role, ...(b.reissue ? { reissue: true } : {}) }, "PUT");
      const code = typeof r?.enrollmentToken === "string" && /^[\x21-\x7e]{8,512}$/.test(r.enrollmentToken) ? r.enrollmentToken : undefined;
      // Returned once to the admin who asked. Never logged or stored here.
      return { member: one(member_(r?.member)), ...(code ? { enrollmentToken: code, ...invited(String(b.project), who.replace(/^user:/, ""), code) } : {}) };
    }
    case "member-remove": {
      const who = field(b.member, 259);
      requireThat(memberName.test(who) && b.confirm === who, 400, "Confirm the removal.");
      return { member: one(member_((await api<{ member?: unknown }>(routes.member(factory, who), undefined, "DELETE"))?.member)) };
    }
    case "credential-toggle":
      requireThat(typeof b.enabled === "boolean");
      return one(credential((await api<{ credential?: unknown }>(routes.credential(factory, id()), { enabled: b.enabled }, "PATCH"))?.credential), id());
    case "credential-remove":
      requireThat(b.confirm === id(), 400, "Confirm the removal.");
      return one(credential((await api<{ credential?: unknown }>(routes.credential(factory, id()), undefined, "DELETE"))?.credential), id());
    case "login-start":
      return one(login(await api(routes.logins(factory), { provider: "codex", label: label(b.label) })));
    case "login-status": return one(login(await api(routes.login(factory, id()))), id());
    case "login-cancel": return one(login(await api(routes.login(factory, id()), undefined, "DELETE")), id());
    case "subscription-toggle":
      requireThat(typeof b.enabled === "boolean");
      return one(subscription((await api<{ subscription?: unknown }>(routes.subscription(factory, id()), { enabled: b.enabled }, "PATCH"))?.subscription), id());
    case "subscription-remove":
      requireThat(b.confirm === id(), 400, "Confirm the removal.");
      return one(subscription((await api<{ subscription?: unknown }>(routes.subscription(factory, id()), undefined, "DELETE"))?.subscription), id());
    case "subscription-refresh":
      return one(subscription((await api<{ subscription?: unknown }>(routes.refresh(factory, id()), {}))?.subscription), id());
    case "account-refresh":
      return one(account((await api<{ account?: unknown }>(routes.accountRefresh(factory, id()), {}))?.account), id());
    case "account-remove":
      requireThat(b.confirm === id(), 400, "Confirm the disconnect.");
      return one(account((await api<{ account?: unknown }>(routes.account(factory, id()), undefined, "DELETE"))?.account), id());
    case "account-share":
      requireThat(typeof b.shared === "boolean");
      return one(account((await api<{ account?: unknown }>(routes.account(factory, id()), { shared: b.shared }, "PATCH"))?.account), id());
    case "account-uses": return accountUses(await api(routes.accountUses(factory, id())));
    case "mcp-list":
      try { return memberMcps(await api(routes.mcps(factory))); }
      // A host from before this has no such route, and answers 404 not_found.
      catch (error) { if (unsupportedRoute(error) || (error instanceof Failure && error.code === "not_found")) return memberMcps(null); throw error; }
    case "mcp-add":
      return one(memberMcp((await api<{ server?: unknown }>(routes.mcps(factory), { name: field(b.name, 40), url: field(b.url, 2048),
        ...(b.token === undefined ? {} : { token: field(b.token, 8192) }), ...(b.header === undefined ? {} : { header: field(b.header, 64) }) }))?.server));
    case "mcp-remove":
      requireThat(b.confirm === id(), 400, "Confirm the removal.");
      return one(memberMcp((await api<{ server?: unknown }>(routes.mcp(factory, id()), undefined, "DELETE"))?.server), id());
    case "connections":
      try { return outsideConnections(await api(connectionRoutes.list)); }
      catch (error) { if (unsupportedRoute(error)) return outsideConnections(null); throw error; }
    case "connection-add":
      requireThat(b.via === "local" || b.via === "key", 400, "Choose how the client connects.");
      return one(outsideConnection((await api<{ connection?: unknown }>(connectionRoutes.list, { name: field(b.name, 60), via: b.via, agent: field(b.agent, 128) }))?.connection));
    case "connection-change":
      requireThat(connectionId(b.id), 400, "Choose a connection.");
      return one(outsideConnection((await api<{ connection?: unknown }>(connectionRoutes.one(b.id), { agent: field(b.agent, 128) }, "PATCH"))?.connection), b.id);
    case "connection-remove":
      requireThat(connectionId(b.id) && b.confirm === b.id, 400, "Confirm the removal.");
      return one(outsideConnection((await api<{ removed?: unknown }>(connectionRoutes.one(b.id), undefined, "DELETE"))?.removed), b.id);
    case "job": {
      const agent = field(b.agent, 40);
      requireThat(/^[a-z][a-z0-9-]*$/.test(agent), 400, "Choose an agent.");
      const r = await api<{ accepted?: unknown; queued?: unknown; position?: unknown }>(routes.jobs(factory), { agent, text: field(b.text, 32000) });
      return { accepted: r?.accepted === true, queued: r?.queued === true,
        position: Number.isSafeInteger(r?.position) ? r.position : undefined };
    }
  }
  throw new Failure(400, "Unknown operation.");
}

// Usage sign-ins (#2137, #2442): the owner's own Claude sign-ins. A member may run the sign-in itself for their own
// Claude (task 453), on their own bearer: the host keeps it for their turns only, and refuses a start without
// accept: true, their confirmation of the notice. A relayed request (x-loxomi-remote) may run the sign-in itself
// (task 33: start, status, code, cancel, through Claude's code page); remove gets 403 before any lookup. The code goes
// to the host once, in its one request, and is never logged, stored or returned here.
export const usageSigninOps: Record<string, string[]> = {
  "usage-signin-start": ["factory", "label", "replace", "accept"], "usage-signin-status": ["factory", "id"],
  "usage-signin-code": ["factory", "id", "code"], "usage-signin-cancel": ["factory", "id"],
  "usage-signin-remove": ["factory", "id", "confirm"],
};
// Task 33: the steps of a sign-in, which work from any browser through Claude's code page. The owner may send these
// remotely; the host gives a relayed request no loopback page and no rows.
export const relayedSigninOps = new Set(["usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel"]);
async function usageSignins(b: Input, host: Host, signal: AbortSignal, transport: Transport, remote = false, member = false) {
  const op = b.op as string;
  requireThat(Object.keys(b).every(key => key === "op" || key === "project" || usageSigninOps[op].includes(key)),
    400, "Unexpected field.");
  const factory = identifier(b.factory);
  const api = client(host, signal, transport);
  // A relayed browser is never on the host's machine: no loopback page reaches it, whatever a host sends (task 33).
  const view = (r: { signin?: unknown } | undefined, id?: string) => {
    const v = one(usageSignin(r?.signin), id);
    if (remote || member) delete v.localUrl;
    return v;
  };
  switch (op) {
    case "usage-signin-start": {
      const name = signinLabel(b.label);
      if (!name) throw new Failure(400, "Name this sign-in (up to 60 characters).", "invalid");
      // Task 38: Sign in again names the Claude sign-in it replaces, and only that.
      const replace = b.replace === undefined ? undefined : identifier(b.replace);
      requireThat(replace === undefined || (member ? /^ms_[0-9a-f]{16}$/ : /^signin-[0-9a-f]{16}$/).test(replace), 400, "Unexpected field.");
      requireThat(b.accept === undefined || (member && b.accept === true), 400, "Unexpected field.");
      return view(await api(routes.usageSignins(factory), { label: name, ...(replace ? { replace } : {}), ...(b.accept ? { accept: true } : {}) }));
    }
    case "usage-signin-status": return view(await api(routes.usageSignin(factory, identifier(b.id))), identifier(b.id));
    case "usage-signin-code": {
      const id = identifier(b.id), code = signinCode(b.code);
      if (!code) throw new Failure(400, "Paste the code exactly as Claude shows it.", "invalid");
      // The code is redacted from anything the host sends back.
      return view(await client(host, signal, transport, [code])(routes.usageSigninCode(factory, id), { code }), id);
    }
    case "usage-signin-cancel": return view(await api(routes.usageSigninCancel(factory, identifier(b.id)), {}), identifier(b.id));
    case "usage-signin-remove": {
      const id = identifier(b.id);
      requireThat(b.confirm === id, 400, "Confirm the removal.");
      const r = await api<{ id?: unknown; removed?: unknown }>(routes.usageSignin(factory, id), undefined, "DELETE");
      requireThat(r?.id === id && r.removed === true, 502, "The host returned an unexpected result.");
      return { id, removed: true };
    }
  }
  throw new Failure(400, "Unknown operation.");
}

// Exchange an enrollment token for a member bearer without the owner's token.
async function signIn(b: Input, base: string, project: string, store: Sessions, signal: AbortSignal, transport: Transport, more: string[]) {
  requireThat(Object.keys(b).every(k => ["op", "project", "enrollmentToken"].includes(k)), 400, "Unexpected field.");
  const code = b.enrollmentToken;
  requireThat(typeof code === "string" && /^[\x21-\x7e]{8,512}$/.test(code), 400, "Enter the enrollment code you were given.");
  const response = await transport(base + routes.auth, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityToken: code }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), redirect: "error", cache: "no-store",
  });
  const raw = (await response.text()).replaceAll(code, "[redacted]");
  if (!response.ok) throw new Failure(response.status === 401 || response.status === 403 ? 401 : response.status,
    response.status < 500 ? "That enrollment code wasn't accepted. Ask a Factory admin for a new one." : "The host couldn't sign you in.");
  let r: { token?: unknown; principal?: unknown; expiresAt?: unknown };
  try { r = JSON.parse(raw); } catch { throw new Failure(502, "The host returned an unexpected sign-in."); }
  const who = principal(r.principal);
  requireThat(typeof r.token === "string" && /^[A-Za-z0-9._~-]{16,1024}$/.test(r.token) && who,
    502, "The host returned an unexpected sign-in.");
  const host = { base, token: r.token };
  const list = factories(await client(host, signal, transport)(routes.factories));
  const session = store.create({ project, base, token: r.token, principal: who, factories: list.map(f => f.id),
    expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : null });
  const headers = new Headers(privateHeaders);
  for (const cookie of [...signedIn(session), ...more]) headers.append("set-cookie", cookie);
  return Response.json({ mode: "member", principal: who, key: session.key }, { headers });
}

/** Task 1494: why a message of the caller's own waits for an account, as the host says it. */
function waitsFor(value: unknown): { waits?: Waits } {
  const w = value as Record<string, unknown> | null;
  if (!w || typeof w !== "object" || typeof w.text !== "string" || typeof w.since !== "string") return {};
  const times = Array.isArray(w.times) ? w.times.slice(0, 4).filter(t => typeof t?.text === "string" && Number.isFinite(t.at)).map(t => ({ text: t.text as string, at: t.at as number })) : [];
  return { waits: { text: w.text.slice(0, 2000), since: w.since, ...(w.connect === "first" || w.connect === "another" ? { connect: w.connect } : {}),
    ...(times.length ? { times } : {}), ...(w.received === true ? { received: true } : {}), ...(w.ready === true ? { ready: true } : {}) } };
}

// Agent chats for a Factory teammate (task 317), on the teammate's own bearer: the same ops as the owner's, with
// exactly these fields, plus the agents' message board, read-only, and their own Sign in with Claude (task 453). resolve
// decides only what waits on them: a call to their own MCP server. Anything else (stop, model, effort, the owner's
// approvals, agent and host settings, attachments, steering)
// is refused here, and again by the host, which decides who is a member and what each may do.
export const memberSessionOps: Record<string, string[]> = {
  directory: [], detail: ["session", "stream"], events: ["session", "stream", "after"],
  send: ["session", "stream", "text", "requestKey"], queued: ["session", "stream"],
  unsend: ["session", "stream", "requestKey"], "send-now": ["session", "stream", "requestKey"], answer: ["session", "stream", "id", "answer"],
  resolve: ["session", "stream", "id", "resolution"],
  // Questions about their own jobs (task 874). They take this path, so that the relay needs nothing new for them.
  "task-asks": queueOps["task-asks"]!, "task-answer": queueOps["task-answer"]!,
  ...messageBoardOps,
  ...Object.fromEntries([...relayedSigninOps].map(op => [op, usageSigninOps[op]])),
};
async function memberChat(b: Input, own: Host, signal: AbortSignal, connect: Connect, transport: Transport, remote: boolean,
  scope?: MemberScope) {
  const allowed = memberSessionOps[b.op as string]!;
  requireThat(Object.keys(b).every(key => key === "op" || key === "project" || allowed.includes(key)), 403,
    "Teammates can read chats, send text messages and answer questions asked of them.");
  if (b.op === "directory") {
    const api = client(own, signal, transport);
    // In this order: /sessions answers 401 to a removed teammate's bearer, which is what ends their sign-in.
    const { sessions } = await api<{ sessions: Session[] }>("/sessions");
    const workers = await api<Worker[]>("/agents");
    requireThat(Array.isArray(workers), 503, "Agent host stopping.");
    return { sessions: Array.isArray(sessions) ? sessions.map(sessionRow) : [], workers: workers.map(memberWorker) };
  }
  if (Object.hasOwn(queueOps, b.op as string)) return queue(b, client(own, signal, transport), scope ?? { factories: [identifier(b.factory)] });
  // The board is one read of the member's own Factory. Without a local sign-in's scope, the host alone decides which.
  if (Object.hasOwn(messageBoardOps, b.op as string)) return messageBoard(b, client(own, signal, transport), scope);
  if (relayedSigninOps.has(b.op as string)) {
    requireThat(!scope || scope.factories.includes(identifier(b.factory)), 404, "Factory not found.");
    return usageSignins(b, own, signal, transport, remote, true);
  }
  return chatOps(b, own, signal, connect, transport, remote);
}

async function dispatch(b: Input, host: Host, signal: AbortSignal, connect: Connect, transport: Transport, remote = false,
  live?: () => boolean) {
  if (typeof b.op === "string" && Object.hasOwn(settingsFields, b.op)) return settings(b, host, signal, transport);
  if (typeof b.op === "string" && Object.hasOwn(usageSigninOps, b.op)) return usageSignins(b, host, signal, transport, remote);
  const api = client(host, signal, transport);
  // Queue ops with the owner's fields: delegated here, never from the member path below.
  if (typeof b.op === "string" && Object.hasOwn(queueOps, b.op)) return queue(b, api);
  // Monitors are owner-only too (#432): the member branch has no route to them.
  if (typeof b.op === "string" && Object.hasOwn(monitorOps, b.op)) return monitors(b, api);
  // The agents' message board (task 350): read-only for people, whoever asks.
  if (typeof b.op === "string" && Object.hasOwn(messageBoardOps, b.op)) return messageBoard(b, api);
  // Task 886: an outside program's sign-in, which only the relay can start. A local page has nothing to sign in from.
  if (typeof b.op === "string" && Object.hasOwn(connectOps, b.op)) {
    requireThat(remote, 403, "Programs sign in on the hosted page.");
    return connectProgram(b, api);
  }
  // Pending approvals across this Factory's agents (#693): owner-only, never on the member branch.
  if (typeof b.op === "string" && Object.hasOwn(approvalOps, b.op)) return factoryApprovals(b, api);
  // Task 180: the host machine's CPU and memory for the sidebar footer. Owner-only: dispatch is the owner's path and the
  // member allowlist below has no route here. Read-only, numbers only (hostStatsView). A host without the route says so.
  if (b.op === "host-stats") {
    requireThat(Object.keys(b).every(key => key === "op" || key === "project"), 400, "Unexpected field.");
    try { return hostStatsView(await api("/host/stats")) satisfies HostStatsReply; }
    catch (error) { if (unsupportedRoute(error)) return { status: "unsupported" } satisfies HostStatsReply; throw error; }
  }
  // Task 702: the owner's settings for this project's agents. Read without a field, changed with one. Owner-only like the above.
  if (b.op === "agent-settings") {
    requireThat(Object.keys(b).every(key => ["op", "project", "maxAgents", "dreaming", "dreamingAll", "keepAwake", "keepAwakeOnBattery"].includes(key)), 400, "Unexpected field.");
    const { maxAgents, dreaming, dreamingAll, keepAwake, keepAwakeOnBattery } = b,
      change = [maxAgents, dreaming, dreamingAll, keepAwake, keepAwakeOnBattery].some(v => v !== undefined);
    requireThat(maxAgents === undefined || validMaxAgents(maxAgents), 400, "Enter a whole number from 1 up.");
    // Null: this project follows the choice for all projects.
    requireThat((dreaming === undefined || dreaming === null || typeof dreaming === "boolean") && (dreamingAll === undefined || typeof dreamingAll === "boolean"), 400, "Dreaming is on or off.");
    requireThat([keepAwake, keepAwakeOnBattery].every(v => v === undefined || typeof v === "boolean"), 400, "Keeping the Mac awake is on or off.");
    try {
      const view = agentSettingsView(await (change ? api("/agents/settings", { maxAgents, dreaming, dreamingAll, keepAwake, keepAwakeOnBattery }, "PATCH") : api("/agents/settings")));
      requireThat(view, 502, "The host returned unexpected settings.");
      return view satisfies AgentSettingsReply;
    } catch (error) { if (unsupportedRoute(error)) return { status: "unsupported" } satisfies AgentSettingsReply; throw error; }
  }
  if (b.op === "directory") {
    const [{ sessions }, workers] = await Promise.all([
      api<{ sessions: Session[] }>("/sessions"), api<Worker[]>("/agents"),
    ]);
    requireThat(Array.isArray(workers), 503, "Agent host stopping.");
    // #2777: each session row's `waiting` is kept only when valid (sessionRow); the rest passes as sent.
    return { sessions: Array.isArray(sessions) ? sessions.map(sessionRow) : sessions, workers: workers.map(worker) };
  }
  if (b.op === "new") return api("/session", {});
  if (b.op === "create" || b.op === "configure") return worker(await api<Worker>("/agents", manage(b)));
  return chatOps(b, host, signal, connect, transport, remote, live);
}

// One chat's ops, for the owner and for a teammate alike. What each may do follows from the role the host gives them.
async function chatOps(b: Input, host: Host, signal: AbortSignal, connect: Connect, transport: Transport, remote: boolean, live?: () => boolean) {
  const api = client(host, signal, transport);
  const sid = identifier(b.session);
  const stream = identifier(b.stream ?? "main");
  const path = "/session/" + sid;
  const target = path + (stream === "main" ? "" : "/stream/" + stream);
  const suffix = "?stream=" + stream;
  // The four effort choices are checked before any host call.
  if (b.op === "effort-choice" || b.op === "session-effort") requireThat(isChoice(b.value), 400, "Choose High, XHigh, Max or Ultra Code.");
  const info = await api<{ sessionId: string; role: Session["role"]; streams: { streamId: string }[]; attachments?: unknown; branch?: unknown;
    you?: unknown; present?: unknown; turns?: unknown }>(path);
  requireThat(info.sessionId === sid, 403);
  requireThat(stream === "main" || info.streams.some(s => s.streamId === stream), 404, "Stream unavailable.");
  const { owner, chat } = rights(info.role);
  const questions = () => api<{ questions: Question[] }>("/questions/pending?session=" + sid).then(r => r.questions);
  const approvals = () => api<{ approvals: Approval[] }>("/approvals/pending")
    .then(r => r.approvals.filter(item => item.sessionId === sid));

  if (b.op === "events") return events(host, sid, b.after ? identifier(b.after) : "", signal, connect, !owner, live);
  if (b.op === "detail") {
    // Task 532: one picture of this chat's history, by the id its message lists. The host checks who may read the chat.
    if (b.image !== undefined) {
      const picture = await api<{ mediaType?: unknown; data?: unknown }>(path + "/image/" + identifier(b.image));
      requireThat(typeof picture?.data === "string" && typeof picture.mediaType === "string" && imageTypes.includes(picture.mediaType), 502, "Image unavailable.");
      return { mediaType: picture.mediaType, data: picture.data };
    }
    const [pending, decisions, model, effort] = await Promise.all([
      questions(), approvals(),
      owner ? api<{ choice: string; choices?: unknown; auto?: unknown }>(path + "/model" + suffix).catch(() => null) : null,
      owner ? sessionEffort(api, path + "/effort" + suffix) : undefined,
    ]);
    const declared = capability(info.attachments), attachments = declared && forRelay(declared, remote);
    // #139: the main chat's git branch (null: not a repository), only from a host that reports it.
    const branch = typeof info.branch === "string" || info.branch === null ? { branch: info.branch } : {};
    // Task 168: the host's named model list and what Auto runs, only when well formed (an older host sends neither).
    const models = modelOptions(model?.choices), auto = autoSteps(model?.auto);
    // Task 317: whose view this is, who has the chat open, and whether a teammate's message runs a turn.
    const you = typeof info.you === "string" && /^user:.{1,254}$/.test(info.you) ? info.you : undefined;
    const present = presentList(info.present), turns = memberTurns(info.turns);
    return { role: info.role, streams: info.streams, questions: pending, approvals: decisions, choice: model?.choice ?? null,
      ...(models ? { models } : {}), ...(auto ? { auto } : {}),
      ...(effort ? { effort } : {}), ...(attachments ? { attachments } : {}), ...branch,
      ...(you ? { you } : {}), ...(present ? { present } : {}), ...(turns ? { turns } : {}) };
  }
  requireThat(chat, 403, "Viewer sessions are read-only.");
  switch (b.op) {
    case "send": {
      // Send queues behind a running turn; steering is only an explicit /steer, which sets steer
      // (text only). requestKey (#648) lets the host replay its ack on a retry instead of queueing
      // twice, and stamps a steer when the running turn takes it.
      // Files (#1607) only where this chat's host declares them; a file-only send has text "".
      requireThat(b.requestKey === undefined || (typeof b.requestKey === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(b.requestKey)));
      requireThat(b.steer === undefined || b.steer === true);
      const key = typeof b.requestKey === "string" ? { requestKey: b.requestKey } : {};
      requireThat(!(b.steer && (b.images || b.files)), 400, "Explicit steering accepts text only.");
      const images = b.images ? attachments(b.images) : undefined;
      let files: FileAttachment[] | undefined;
      if (b.files !== undefined) {
        const limits = capability(info.attachments);
        if (!limits) refuse(400, "This host accepts images only. Update LM on the host to attach other files.", "files_unsupported");
        files = attachedFiles(b.files, forRelay(limits, remote), (images ?? []).reduce((n, i) => n + Buffer.from(i.data, "base64").length, 0));
      }
      // Task 532: images alone (text "") only where the host takes them, said in words a person can act on.
      const bare = !!images && !files && typeof b.text === "string" && !b.text.trim();
      if (bare && !capability(info.attachments)?.imageOnly) refuse(400, imagesNeedText, "text_required");
      const text = files || bare ? (requireThat(typeof b.text === "string" && b.text.length <= 100000), b.text as string) : field(b.text);
      // #2794: an agent's main chat goes through the Factory queue, which refuses text over agentTextLimit. An older
      // host answers that with a code-less 503 ("Delivery uncertain", with a Retry that can't succeed), so it's refused
      // here and never reaches the host. Only a longer text asks whose session this is (an agent's agentId is its chat's
      // session id, as for effort-choice); if that read fails, the send goes on as before. Plain chats keep 100,000.
      if (stream === "main" && text.length > agentTextLimit && await api<Worker[]>("/agents")
        .then(w => Array.isArray(w) && w.some(a => a?.agentId === sid), () => false))
        refuse(400, agentTextLimitText, "text_too_long", { limit: agentTextLimit });
      const attached = files ? { files } : {};
      return images ? api(target + "/images", { text, images, ...attached, ...key })
        : api(target + "/message", { text, ...attached, ...key, ...(b.steer ? { steer: true } : {}) });
    }
    case "steer": return api(path + "/steer" + suffix, { text: field(b.text) });
    // #648: the caller's own queued inputs for a reload, and removing one. The host only ever lists
    // the caller's keyed inputs; the bridge passes on just these fields, images as metadata only.
    case "queued": {
      const r = await api<{ inputs?: unknown }>(path + "/queue" + suffix);
      const inputs = Array.isArray(r?.inputs) ? r.inputs : [];
      return { inputs: inputs.flatMap((i: Record<string, unknown>) => {
        if (!i || typeof i.requestKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(i.requestKey) || typeof i.text !== "string") return [];
        const images = Array.isArray(i.images) ? i.images.map((m: Record<string, unknown>) => ({
          mediaType: String(m?.mediaType ?? ""), ...(typeof m?.size === "number" ? { size: m.size } : {}) })) : undefined;
        const files = fileList(i.files);
        // #1631: a send the host holds until its images come again, and when it gives up.
        const awaiting = i.state === "awaiting_attachment" ? { state: i.state, ...(typeof i.expiresAt === "string" ? { expiresAt: i.expiresAt } : {}) } : {};
        return [{ requestKey: i.requestKey, text: i.text, ...(images?.length ? { images } : {}), ...(files ? { files } : {}), ...awaiting,
          ...(i.imagesUnknown === true ? { imagesUnknown: true } : {}), ...waitsFor(i.waits),
          ...(typeof i.position === "number" ? { position: i.position } : {}),
          ...(typeof i.queuedAt === "string" || typeof i.queuedAt === "number" ? { queuedAt: i.queuedAt } : {}),
          streamId: typeof i.streamId === "string" ? i.streamId : stream }];
      }) };
    }
    case "unsend": {
      requireThat(typeof b.requestKey === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(b.requestKey));
      return api(path + "/queue/" + b.requestKey, undefined, "DELETE");
    }
    case "send-now": {
      requireThat(typeof b.requestKey === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(b.requestKey));
      return api(path + "/queue/" + b.requestKey + "/send", {});
    }
    case "branch": return api(path + "/branch", { task: field(b.task) });
    case "merge":
      requireThat(stream !== "main" && b.confirm === stream);
      return api(target + "/merge", {});
    case "answer": {
      const id = identifier(b.id);
      requireThat((await questions()).some(q => q.id === id && (q.streamId ?? "main") === stream),
        409, "Question unavailable in this stream.");
      return api("/questions/" + id + "/answer", { answer: field(b.answer) });
    }
  }
  if (b.op === "resolve") {
    const id = identifier(b.id);
    requireThat(b.resolution === "approved" || b.resolution === "denied");
    // The host lists, and lets each person decide, only the approvals that are theirs.
    requireThat((await approvals()).some(a => a.id === id), owner ? 409 : 403, owner ? "Approval unavailable in this session." : "Only the owner can decide that.");
    return api("/approvals/" + id + "/resolve", { resolution: b.resolution, scope: "once" });
  }
  requireThat(owner, 403, "Session owner required.");
  switch (b.op) {
    case "stop": return api(path + "/stop" + suffix, {});
    case "model":
      // The host checks the value against its own list (which grows with its engines); only the shape is checked here.
      requireThat(modelValue.test(field(b.choice)));
      return api(path + "/model" + suffix, { choice: b.choice });
    case "effort":
      requireThat(efforts.includes(field(b.args)));
      return api(path + "/effort", { streamId: stream, args: b.args });
    case "session-effort": {
      // A plain chat's own choice (#1134). Only offered for a view the host marked scope "session"; an agent's
      // session is refused by the host (409) and never retried on the agent route, and vice versa.
      requireThat(owner, 403, "Only the owner can change effort.");
      try {
        const reply = await api<{ effort?: unknown }>(path + "/effort", { streamId: stream, value: b.value });
        const view = sessionEffortView(reply?.effort);
        requireThat(!!view, 502, "The host didn't confirm this chat's effort.");
        return { effort: view };
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        if (error.code === "invalid") throw new Failure(400, "Choose High, XHigh, Max or Ultra Code.", error.code);
        if (error.code === "agent_session")
          throw new Failure(409, "This chat belongs to an agent. Its effort is set for the agent.", error.code);
        throw error;
      }
    }
    case "effort-choice": {
      // One choice for both engines (#727). The agent is resolved from the host, never from the client.
      requireThat(owner, 403, "Only the owner can change effort.");
      requireThat(isChoice(b.value), 400, "Choose High, XHigh, Max or Ultra Code.");
      const find = async () => (await api<Worker[]>("/agents")).find(w => w.agentId === sid);
      const agent = await find();
      const view = effortView(agent?.effort, !!agent);
      // No `options` means the host can't store one choice; never fall back to the per-provider route.
      requireThat(view.support === "choice", 409, view.support === "none" ? view.reason : "");
      requireThat(!!(view.support === "choice" && view.options.find(o => o.value === b.value)?.offered), 409, "Not offered by this host.");
      requireThat(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(agent!.name), 502, "Unexpected agent name from the host.");
      try {
        // 200 is {effort: <view>}: report what the host now holds, not what was asked for. A reply
        // without the full view (no options) is confirmed by re-reading the directory.
        const reply = await api<{ effort?: unknown }>("/agents/" + agent!.name + "/effort", { value: b.value }, "PATCH");
        const confirmed = effortView(reply?.effort, true);
        return { effort: confirmed.support === "choice" ? confirmed : effortView((await find())?.effort, true) };
      } catch (error) {
        if (error instanceof Failure && error.code === "invalid") throw new Failure(400, "Choose High, XHigh, Max or Ultra Code.", error.code);
        if (error instanceof Failure && error.code === "agent_not_found") {
          // The host only changes agents whose loop is attached; an idle agent isn't gone.
          const now = await find().catch(() => undefined);
          const idle = now && effortView(now.effort, true);
          throw new Failure(idle && idle.support === "none" && idle.reason === notRunning ? 409 : 404,
            idle && idle.support === "none" && idle.reason === notRunning ? notRunning : "This agent is no longer on the host.", error.code);
        }
        throw error;
      }
    }
    default: throw new Failure(400, "Unknown operation.");
  }
}

function answer(error: unknown) {
  const failure = error instanceof Failure ? error : new Failure(503, "Host unavailable. Check lm agents status.");
  const { index, limit } = failure as Failure & Detail;
  return Response.json({ error: failure.message, ...(failure.code ? { code: failure.code } : {}),
    ...(Number.isSafeInteger(index) ? { index } : {}), ...(Number.isSafeInteger(limit) ? { limit } : {}) },
    { status: failure.status, headers: privateHeaders });
}

// One chat op for a teammate who signed in on the hosted page (task 317). The connector verified the person and holds
// their own bearer; there is no cookie or session here, and the owner's registration is never read. The request is a
// remote one, so it is marked and held to the relay's limits like the owner's.
export async function memberRequest(body: Input, own: Host, signal: AbortSignal, connect: Connect, transport: Transport = fetch) {
  try {
    requireThat(typeof body.op === "string" && Object.hasOwn(memberSessionOps, body.op), 403, "Only the owner can do that.");
    const result = await memberChat(body, validateHost(own), signal, connect, relayed(transport), true);
    return result instanceof Response ? result : Response.json(result, { headers: privateHeaders });
  } catch (error) { return answer(error); }
}

/** The page's one entry point. A browser is the owner only with an owner key, and a teammate only with their session. */
export async function bridge(req: Request, connect: Connect, lookup = connection, list = projects,
  transport: Transport = fetch, store: Sessions = sessions(), keys: OwnerKeys = ownerKeys()) {
  return serve(req, connect, lookup, list, transport, store, keys);
}

/** One owner request that came through the relay. The connector calls this in its own process, after it verified the
 *  person's Google identity and the owner's approval of it (packages/remote/src/ownerBridge.ts). No HTTP route leads here. */
export async function relayedOwner(req: Request, connect: Connect, lookup = connection, list = projects, transport: Transport = fetch) {
  if (!req.headers.has("x-loxomi-remote")) return answer(new Failure(403, "A relayed request is needed."));
  return serve(req, connect, lookup, list, transport, undefined, undefined, { kind: "owner" });
}

async function serve(req: Request, connect: Connect, lookup: typeof connection, list: typeof projects, transport: Transport,
  store: Sessions | undefined, keys: OwnerKeys | undefined, proven?: Mode) {
  // #1828 r44: a request the connector relayed (x-loxomi-remote, any value) marks every host API request made for it, so
  // the host narrows its answer (no usage sign-in reads, rows or canAdd.usageSignin). Only ever narrows: unmarked
  // requests reach the host unchanged.
  if (req.headers.has("x-loxomi-remote")) transport = relayed(transport);
  try {
    const body = await input(req);
    const port = localPort();
    const current = proven ?? mode(req, store!, keys!, port);
    const reply = (value: unknown, cookies: string[]) => {
      const headers = new Headers(privateHeaders);
      for (const cookie of cookies) headers.append("set-cookie", cookie);
      return Response.json(value, { headers });
    };
    if (body.op === "session") return current.kind === "owner"
      ? reply({ mode: "owner", ...(!proven && canJoin() ? { teams: true } : {}) }, current.key ? [ownerSignedIn(current.key, port)] : [])
      : reply(current.kind === "member" ? { mode: "member", principal: current.session.principal, project: current.session.project }
        : { mode: "signed-out", reason: current.reason }, []);
    // The one-time code of `lm web open`, or of LM.app, for this browser's own key. `key` is the half the page keeps.
    if (body.op === "open" && !proven) {
      requireThat(Object.keys(body).every(k => k === "op" || k === "code") && typeof body.code === "string", 400, "Unexpected field.");
      const key = keys!.redeem(body.code, port);
      // A browser that is already open keeps its key, so its other tabs stay signed in.
      if (key && current.kind === "owner") { keys!.revoke(key); return reply({ mode: "owner" }, [ownerSignedIn(current.key!, port)]); }
      requireThat(key, 401, "That address was used already or ran out. " + OPEN_HINT);
      if (current.kind === "member") store!.delete(current.session.id);
      return reply({ mode: "owner", key: key.page }, [ownerSignedIn(key, port), ...memberCleared]);
    }
    if (body.op === "sign-out" && !proven) {
      if (current.kind === "owner") {
        keys!.revoke(current.key!);
        return reply({ mode: "signed-out" }, [ownerSignedOut(port)]);
      }
      if (current.kind === "member") store!.delete(current.session.id);
      return reply({ mode: "signed-out" }, signedOut);
    }
    // Everything else needs somebody. Only a teammate's one-time code is taken from a browser that is nobody's yet.
    if (current.kind === "signed-out" && body.op !== "sign-in") throw new Failure(401, current.reason, "signed_out");
    let allowed: ReturnType<typeof projects>;
    try { allowed = list(); }
    catch { throw new Failure(500, "Check FACTORY_PROJECTS in the app environment."); }
    // The teams that this Mac joined (task 993): in LM.app only, for its owner, and never for a request that came through a relay.
    const here = current.kind === "owner" && !proven && !req.headers.has("x-loxomi-remote");
    if (here) allowed = [...allowed, ...teamProjects()];
    if (typeof body.op === "string" && Object.hasOwn(joinOps, body.op)) {
      requireThat(here, 403, "Only the owner of this Mac can join a team here.");
      return Response.json(await join(body), { headers: privateHeaders });
    }
    if (body.op === "projects") return Response.json(allowed.filter(p => current.kind === "owner" || (current.kind === "member" && current.session.project === p.id))
      .map(p => ({ id: p.id, name: p.name, ...(p.machine ? { machine: p.machine } : {}), ...(p.team ? { team: p.team } : {}) })), { headers: privateHeaders });
    if (body.op === "sign-in" && !proven) {
      requireThat(current.kind !== "member", 409, "Sign out first.");
      const done = (r: Response) => { if (r.ok && current.kind === "owner") keys!.revoke(current.key!); return r; };
      const drop = [ownerSignedOut(port)];
      // A browser that is nobody's doesn't learn which projects there are, so its code is tried on each.
      const at = allowed.filter(p => body.project === undefined ? !p.machine : p.id === body.project);
      requireThat(at.length, 404, "Unknown project.");
      let refused: unknown;
      for (const p of at) {
        try { return done(await signIn(body, validateHost(await lookup(p)).base, p.id, store!, req.signal, p.machine ? relayed(transport) : transport, drop)); }
        catch (error) {
          // The answer worth showing is the host's, not that some other project isn't running.
          if (!(error instanceof Failure) || at.length === 1 || error.status === 400) throw error;
          if (!refused || error.status === 401) refused = error;
        }
      }
      throw refused;
    }
    const project = allowed.find(p => p.id === body.project);
    requireThat(project, 404, "Unknown project.");
    // What the study of the teammate's own past work does (task 981) stays on this Mac.
    if (typeof body.op === "string" && Object.hasOwn(studyOps, body.op)) {
      requireThat(here && project.team, 403, "Bring your agents works in a team's project in LM.app.");
      return Response.json(await study(body, project.team, req.signal), { headers: privateHeaders });
    }
    if (project.team) {
      const result = await teamRequest(body, project, req.signal, typeof body.op === "string" && Object.hasOwn(memberSessionOps, body.op));
      return result instanceof Response ? result : Response.json(result, { headers: privateHeaders });
    }
    // A project on an SSH machine (task 120) is remote to its host exactly as a forwarded remote UI was: every host
    // request is marked x-loxomi-remote, and the ops that only make sense on the host's own computer are refused.
    const remote = req.headers.has("x-loxomi-remote") || !!project.machine;
    if (project.machine && !req.headers.has("x-loxomi-remote")) transport = relayed(transport);
    // Remote access on this Mac (#1937): owner session only, answered locally without lm, never for a request the
    // connector relayed (x-loxomi-remote). Members get 403 below.
    if (typeof body.op === "string" && Object.hasOwn(remoteLocalOps, body.op)) {
      requireThat(!remote, 403, "Remote access is managed on this Mac only.");
      if (current.kind === "owner") return Response.json(await remoteLocal(body, project.id), { headers: privateHeaders });
    }
    // Usage sign-ins (#2442): a relayed request may only run the sign-in itself (task 33); removing one stays on this Mac.
    if (typeof body.op === "string" && Object.hasOwn(usageSigninOps, body.op) && !relayedSigninOps.has(body.op))
      requireThat(!remote, 403, "Usage sign-ins are managed on this Mac only.");
    const registered = validateHost(await lookup(project));
    if (current.kind === "owner") {
      const { key } = current;
      const result = await dispatch(body, registered, req.signal, connect, transport, remote, key && (() => keys!.valid(key, port)));
      return result instanceof Response ? result : Response.json(result, { headers: privateHeaders });
    }
    // Member browsers never use the owner's token, for any operation or stream.
    requireThat(current.kind === "member" && store, 401, "Sign in again.");
    const member = current.session;
    requireThat(member.project === project.id, 401, "This sign-in belongs to another workspace. Sign out, then sign in here.");
    // The host restarted on another port. It still knows this member's bearer, by its hash, while they are a member.
    member.base = registered.base;
    // Queue ops for members use the member's bearer, an exact field allowlist and host caps.
    const queueOp = typeof body.op === "string" && Object.hasOwn(memberQueueOps, body.op);
    const chatOp = typeof body.op === "string" && Object.hasOwn(memberSessionOps, body.op);
    requireThat(typeof body.op === "string" && (Object.hasOwn(settingsFields, body.op) || queueOp || chatOp), 403,
      "Only the owner can do that. Teammates can use chats, the queue and their own settings.");
    try {
      const own = { base: member.base, token: member.token };
      const result = chatOp ? await memberChat(body, own, req.signal, connect, transport, remote, member)
        : queueOp ? await queue(body, client(own, req.signal, transport), member)
        : await settings(body, own, req.signal, transport, member);
      return result instanceof Response ? result : Response.json(result, { headers: privateHeaders });
    } catch (error) {
      // 401: bearer gone (expired or host restarted). factory_not_found: this member was removed.
      if (!(error instanceof Failure && (error.status === 401 || error.code === "factory_not_found"))) throw error;
      store.delete(member.id);
      throw new Failure(401, error.status === 401 ? "Your member sign-in expired. Sign in again."
        : "You no longer have access to this Factory. Ask an admin, then sign in again.");
    }
  } catch (error) { return answer(error); }
}
