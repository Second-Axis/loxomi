// The remote surface for a Factory teammate: Settings, team jobs, the Queue and
// the agent chats. Stop, model, effort, the owner's approvals and agent or host
// settings are the owner's, so they're never offered to a member. This is only an operation
// allowlist. Membership and role come from the host alone: the member's own
// bearer gets 403/404 for anything the host doesn't allow.

/** Agent chats (task 317) and the agents' message board, read-only (task 350): run through the console's own bridge with
 *  the member's bearer (ownerBridge.ts memberDispatch). resolve: only an approval that waits on this member. The same names as the bridge's memberSessionOps. */
// Task 453: the usage-signin ops are a teammate's own Sign in with Claude, for the turns they start. The host keeps each
// person's apart, and removing one is subscription-remove; usage-signin-remove stays the owner's, on their Mac.
// Task 874: the questions agents have open for this teammate, about their own jobs, and their answer. The host gives each person
// only what was put to them, and takes an answer from nobody else.
export const MEMBER_CHAT_OPS = new Set(["directory", "detail", "events", "send", "queued", "unsend", "send-now", "answer", "resolve", "message-board",
  "task-asks", "task-answer",
  "usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel"]);

/** Task 886: the page's two steps for a program that signs in to LM's MCP address: the choices, then the person's yes.
 *  The relay replaces the program's request with what it checked (mcpEntry.ts), and the host answers for its own person only. */
export const CONNECT_OPS = new Set(["connect-choices", "connect-approve"]);
/** Task 884: a person's own connections, in Settings. */
export const CONNECTION_OPS = new Set(["connections", "connection-add", "connection-change", "connection-remove"]);
export const connectOp = (op: unknown): op is string => typeof op === "string" && CONNECT_OPS.has(op);

export const REMOTE_OPS = new Set([
  // One-time enrollment binding: exchanges an admin-issued code at the host's POST /auth.
  "enroll",
  "factories", "team", "capacity", "member-set", "member-remove",
  "credential-add", "credential-toggle", "credential-remove",
  "login-start", "login-status", "login-cancel",
  "subscription-toggle", "subscription-remove", "subscription-refresh", "job",
  // The member's own remote MCP servers (task 317). The host answers only their holder.
  "mcp-list", "mcp-add", "mcp-remove",
  // Sharing one's own account with the team, and who used it (task 455). The host answers only its holder.
  "account-share", "account-uses",
  // Task 981: the agents a teammate brings from their own computer, and what became of them. The fields and the route are the
  // connector's and the host's (settings.ts), so the relay needs only the name. An older relay refuses it with 403.
  "bring-agents",
  // Member Queue under /factories/:id/tasks… The host enforces visibility and caps.
  "tasks", "task", "task-create", "task-update", "task-message",
  ...MEMBER_CHAT_OPS, ...CONNECT_OPS, ...CONNECTION_OPS,
]);

export const memberChatOp = (op: unknown): op is string => typeof op === "string" && MEMBER_CHAT_OPS.has(op);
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
  "account-refresh", "account-remove", "account-share", "account-uses", "job",
  // Task 33: the steps of a Claude usage sign-in (bridge relayedSigninOps). Removing one stays on the Mac.
  "usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel",
  // Queue (tasks-bridge queueOps), monitors and approvals.
  "tasks", "task", "task-create", "task-update", "task-message",
  // Task 394: the questions agents have open for the owner, and the owner's answer. A relay or
  // connector released before this refuses both with 403, and the clients then say where else to answer.
  "task-asks", "task-answer",
  "monitors", "monitor-pause", "monitor-remove",
  "approvals", "approval-decide",
  // Sessions and agents.
  "directory", "new", "create", "configure",
  "events", "detail", "send", "steer", "queued", "unsend", "send-now", "branch", "merge",
  "answer", "resolve", "stop", "model", "effort", "session-effort", "effort-choice",
  // Task 180: the host machine's CPU and memory for the sidebar footer (read-only, numbers only). A relay or
  // connector released before this refuses it with 403 and the footer hides the numbers.
  "host-stats",
  // Task 702: how many agents may work at once in this project (read and change). An older relay or connector refuses it with
  // 403 and the Settings tab says that it can't be changed there yet.
  "agent-settings",
  // Task 350: the agents' message board, read-only. An older relay or connector refuses it with 403 and the page shows no entry.
  "message-board",
  // Remote machines (docs/REMOTE-MACHINES.md): list machines and their projects, connect,
  // confirmed setup, disconnect. Any other owner op reaches another machine or project
  // through its optional `target`, which the relay passes through unchanged.
  "machines", "machine-connect", "machine-setup", "machine-disconnect",
  ...CONNECT_OPS, ...CONNECTION_OPS,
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
