// The remote surface: Factory Settings and team jobs, which are the
// operations a member bearer can actually use under backend v2. Sessions,
// events, approvals and agents need the owner bearer, so they're never
// offered remotely. This is only an operation allowlist. Membership and role
// come from the host alone: the member's own bearer gets 403/404 for
// anything the host doesn't allow.

export const REMOTE_OPS = new Set([
  // One-time enrollment binding: exchanges an admin-issued code at the host's POST /auth.
  "enroll",
  "factories", "team", "capacity", "member-set", "member-remove",
  "credential-add", "credential-toggle", "credential-remove",
  "login-start", "login-status", "login-cancel",
  "subscription-toggle", "subscription-remove", "subscription-refresh", "job",
  // Member Queue under /factories/:id/tasks… The host enforces visibility and caps.
  "tasks", "task", "task-create", "task-update", "task-message",
]);

export const remoteOp = (op: unknown): op is string => typeof op === "string" && REMOTE_OPS.has(op);

// #1770 (r42). Any verified Google identity may ask who it is (session) and may
// explicitly ask the Mac's owner for owner access (owner-request). The connector
// answers both itself and grants nothing; only the owner's local approval does.
export const PUBLIC_OPS = new Set(["session", "owner-request"]);

// The ops a verified, host-bound OWNER may send remotely. They are the
// owner dispatch of apps/factory-ui/lib/bridge.ts, minus everything local-only.
// This is still only an allowlist: the connector decides owner vs member per
// request from the host-held binding, and the host enforces roles. The relay
// can't tell owners from members, so its gate is the union (relayOp).
export const OWNER_OPS = new Set([
  // Settings (bridge settingsFields).
  "factories", "team", "capacity", "member-set", "member-remove",
  "credential-toggle", "credential-remove",
  "login-start", "login-status", "login-cancel",
  "subscription-toggle", "subscription-remove", "subscription-refresh",
  "account-refresh", "account-remove", "job",
  // Task 33: the steps of a Claude usage sign-in (bridge relayedSigninOps). Removing one stays on the Mac.
  "usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel",
  // Queue (tasks-bridge queueOps), monitors and approvals.
  "tasks", "task", "task-create", "task-update", "task-message",
  "monitors", "monitor-pause", "monitor-remove",
  "approvals", "approval-decide",
  // Sessions and agents.
  "directory", "new", "create", "configure",
  "events", "detail", "send", "steer", "queued", "unsend", "branch", "merge",
  "answer", "resolve", "stop", "model", "effort", "session-effort", "effort-choice",
  // Task 180: the host machine's CPU and memory for the sidebar footer (read-only, numbers only). A relay or
  // connector released before this refuses it with 403 and the footer hides the numbers.
  "host-stats",
  // Remote machines (docs/REMOTE-MACHINES.md): list machines and their projects, connect,
  // confirmed setup, disconnect. Any other owner op reaches another machine or project
  // through its optional `target`, which the relay passes through unchanged.
  "machines", "machine-connect", "machine-setup", "machine-disconnect",
]);

// Never relayed: owner-binding approval and connector enablement stay on the Mac
// (owner-authenticated :3410 only); project lists and sign-in/out belong to the
// hosted client.
const LOCAL_ONLY = /^(?:remote-.*|projects|sign-in|sign-out)$/;

export const ownerOp = (op: unknown): op is string =>
  typeof op === "string" && OWNER_OPS.has(op) && !LOCAL_ONLY.test(op);
export const publicOp = (op: unknown): op is string => typeof op === "string" && PUBLIC_OPS.has(op);
/** The relay's gate: it can't tell owners from members, so it allows the union. */
export const relayOp = (op: unknown): op is string =>
  typeof op === "string" && !LOCAL_ONLY.test(op) && (remoteOp(op) || publicOp(op) || ownerOp(op));
