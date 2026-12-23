// Remote machines contract, version 1.
//
// LM runs on other computers over SSH. The owner adds a machine by its
// ~/.ssh/config Host alias or by user@host[:port]. LM uses the system ssh
// client with the owner's own SSH config, keys and agent, and host-key
// verification always on (never StrictHostKeyChecking=no or accept-new). LM
// never copies private keys and never stores passwords.
//
// Task 120 (additive): the owner can do everything from the app. ssh's own
// questions (an unknown host key, a password, a key passphrase) reach the owner
// as `prompt` events through SSH_ASKPASS, and the answers come back over the
// caller's stdin (CLI JSON mode) or the terminal. A secret lives only in the
// memory of the link for that connection. Setup needs only SSH, a POSIX shell
// and tar on the remote: LM brings Bun from this Mac, and remote projects are
// shown in this Mac's own LM web app through `target` routing, so the remote
// runs no web UI and needs no Node.js or npm.
//
// This file is the whole contract. It has no runtime dependencies beyond
// plain TypeScript and node:crypto, so a Node consumer (the Electron desktop
// app) can import its types and pure helpers. Stability rules:
//   - STABLE: every exported name, field and string value below. Changes are
//     additive only: new optional fields, new union members, new ops.
//     Consumers must ignore unknown fields and treat an unknown state, event
//     type or error code as the nearest generic one ("error", "internal").
//   - PROVISIONAL: fields marked @provisional may change shape before v2.
//
// Three surfaces share these shapes:
//   1. CLI JSON mode (desktop app, scripts): `lm machines … --json`, see CLI below.
//   2. In-process TypeScript API (Bun consumers inside LM): `MachinesApi`.
//   3. Remote clients (iOS app, hosted web UI) through this Mac's LM: the
//      relay's POST /v1/factory and the host's POST /factory, see REMOTE OPS below.
// Docs: docs/REMOTE-MACHINES.md. JSON Schema: docs/remote-machines.schema.json.

import { createHash } from "node:crypto";

export const MACHINES_CONTRACT_VERSION = 1;

// ------------------------------------------------------------------ records

/** "local" is always This Mac. Saved SSH machines get a slug id at add time. */
export const LOCAL_MACHINE_ID = "local";

/** A saved SSH machine: ~/.loxomi/machines.json (0600, atomic writes). Persists across restarts. */
export interface MachineRecord {
  /** Stable id, [a-z0-9][a-z0-9-]{0,39}, never "local". Derived from the name at add time. */
  id: string;
  /** Display name, unique case-insensitively. Defaults to the alias or host. */
  name: string;
  /** What the owner typed, normalized: an ssh_config Host alias, or user@host[:port]. */
  target: string;
  /** How `target` reaches ssh: an alias is passed as-is (ssh_config applies), an address as -p/-l. */
  address: MachineAddress;
  /** ISO 8601. */
  addedAt: string;
  /** ISO 8601, set after each successful connection. */
  lastConnectedAt?: string;
  /** The LM commit installed on the remote by the last confirmed setup. */
  installedCommit?: string;
  /** Remote project directories opened on this machine, most recent first, at most 20. */
  recentProjects: string[];
  /** Options LM adds to every ssh call for this machine (task 120; absent: none). */
  ssh?: MachineSshOptions;
}

/** Per-machine ssh options kept in LM's own store. The owner's ~/.ssh/config still applies on top. */
export interface MachineSshOptions {
  /** A private key file on this Mac, absolute. Passed as -o IdentityFile=<file>. Set by the add form or by key-install. */
  identityFile?: string;
  /** A jump host: a saved machine id, an ~/.ssh/config Host alias or user@host[:port]. Passed as -J. */
  proxyJump?: string;
  /** The Host alias LM wrote into ~/.ssh/config for this machine, at the owner's request (add --write-ssh-config). */
  sshConfigHost?: string;
}

export type MachineAddress =
  | { kind: "alias"; alias: string }
  | { kind: "address"; host: string; user?: string; port?: number };

/** Connection state of one machine on this Mac. */
export type MachineState =
  | "disconnected"   // no link
  | "connecting"     // ssh is opening the connection
  | "checking"       // connected; probing the remote for what LM needs
  | "setup-required" // connected, but the remote lacks LM or a prerequisite; waits for confirmation
  | "setting-up"     // confirmed setup is running (copy LM, install dependencies)
  | "connected"      // ready: remote LM present and the link is up
  | "reconnecting"   // the link dropped; retrying with backoff (1 s doubling to 30 s)
  | "error";         // stopped on an error that needs the owner (see lastError)

export const MACHINE_STATES: readonly MachineState[] = [
  "disconnected", "connecting", "checking", "setup-required", "setting-up", "connected", "reconnecting", "error",
];

export type MachineErrorCode =
  | "invalid_target"     // not an alias or user@host[:port]
  | "invalid_name"
  | "duplicate"          // a machine with this name or target exists
  | "not_found"          // no saved machine by that id or name
  | "ssh_missing"        // no system ssh client
  | "host_key_unknown"   // first contact: verify the key with a plain `ssh <target>` in a terminal once
  | "host_key_changed"   // REMOTE HOST IDENTIFICATION HAS CHANGED: LM never overrides this
  | "auth_failed"        // Permission denied: no usable key or agent identity
  | "unreachable"        // DNS, refused, timeout, no route
  | "ssh_failed"         // any other ssh failure
  | "unsupported_remote" // not Linux or macOS, or an unsupported CPU
  | "prerequisite_missing" // a tool LM will not install itself (see RemoteCheck.blockers)
  | "setup_required"     // remote lacks LM; needs explicit confirmation
  | "setup_failed"
  | "project_missing"    // the remote project directory does not exist
  | "host_failed"        // the remote LM host did not start
  | "web_failed"         // the remote LM web UI did not start
  | "port_in_use"        // the requested local port is taken
  | "busy"               // another operation on this machine is running
  | "not_connected"
  | "invalid_request"
  | "internal"
  // task 120 (additive)
  | "no_internet"        // the remote can't reach the package registry LM installs from
  | "disk_full"          // not enough free space on the remote (or "No space left on device")
  | "cancelled"          // the owner cancelled a prompt (password, passphrase or host key)
  | "key_failed";        // creating or installing an SSH key failed

export interface MachineError {
  code: MachineErrorCode;
  /** One or two plain sentences for the owner. No secrets, no key material. */
  message: string;
  /** ISO 8601. */
  at: string;
  /** task 120: the in-app action that fixes it, when one exists. Show it as a button. */
  fix?: MachineFix;
  /** task 120: a command for the owner, only where no in-app action exists (or for the CLI). */
  command?: string;
  /** task 120: host_key_changed only: the saved key and the key the machine offers now. */
  hostKey?: HostKeyChange;
}

/**
 * What fixes an error, as an app action (task 120):
 *   retry             connect again (with prompts, so a password or a host key can be answered)
 *   trust-host-key    `lm machines trust NAME`: show the key's fingerprint, record it after the owner trusts it
 *   replace-host-key  `lm machines replace-host-key NAME --fingerprint F --yes`: only after the owner compared the fingerprints
 *   set-up-key-login  `lm machines key-install NAME`: install a public key so later logins need no password
 *   install-lm        `lm machines setup NAME --yes`: the confirmed first-time setup
 *   update-lm         `lm machines setup NAME --yes`: install this Mac's newer LM there
 *   edit-machine      `lm machines edit NAME …`: fix the address, user, port, key or jump host
 */
export type MachineFix = "retry" | "trust-host-key" | "replace-host-key" | "set-up-key-login" | "install-lm" | "update-lm" | "edit-machine";

/** A changed host key (task 120). LM never accepts it on its own. */
export interface HostKeyChange {
  /** The name the key is saved under in known_hosts, e.g. "devbox" or "[10.0.0.5]:2222". */
  host: string;
  /** The key the machine offers now. */
  keyType: string;            // "ED25519", "ECDSA", "RSA"
  fingerprint: string;        // "SHA256:…"
  /** The saved key(s) it no longer matches. */
  previous: { keyType: string; fingerprint: string; file: string; line?: number }[];
  /** The known_hosts file LM would back up and edit on replace-host-key. */
  knownHostsFile: string;
}

// ------------------------------------------------------------------ remote check and setup

/** What a read-only probe of the remote found. Probing changes nothing on the remote. */
export interface RemoteCheck {
  machine: string;
  os: string;            // uname -s, e.g. "Linux", "Darwin"
  arch: string;          // uname -m
  home: string;          // remote $HOME
  tools: {
    bun: string | null;  // version, or null when missing
    node: string | null;
    npm: string | null;
    tar: boolean;
    curl: boolean;
    unzip: boolean;
    /** task 120: gzip, used to compress what LM copies when present. */
    gzip?: boolean;
  };
  /** task 120: free space in the remote $HOME, in MB, when known. */
  diskFreeMb?: number;
  /** task 120: the Bun build LM copies there, e.g. "bun-linux-x64" or "bun-linux-aarch64-musl"; null when unsupported. */
  bunTarget?: string | null;
  lm: {
    /** The local commit a setup would install. */
    localCommit: string;
    /** The commit installed at ~/.loxomi/lm/<commit> and selected by ~/.loxomi/lm/current, or null. */
    installedCommit: string | null;
    /** installedCommit === localCommit. An older install still works; setup updates it. */
    current: boolean;
  };
  /** True when connect can proceed without setup. */
  ready: boolean;
  /** Steps a confirmed setup would run, in order. Empty when nothing is needed. */
  steps: SetupStep[];
  /** Problems setup cannot fix. While non-empty, setup refuses with the first blocker's code. */
  blockers: { code: "unsupported_remote" | "prerequisite_missing" | "disk_full"; message: string }[];
}

export type SetupStepId =
  | "install-bun"      // task 120: Bun for the remote's OS and CPU, fetched on this Mac (checksum verified) and copied over ssh into ~/.loxomi/bun; no sudo, no curl or unzip there
  | "copy-lm"          // `git archive` of this Mac's LM commit, streamed over ssh into ~/.loxomi/lm/<commit>
  | "install-deps"     // bun install --frozen-lockfile in that directory (needs the remote to reach registry.npmjs.org)
  | "install-ui-deps"  // npm ci in its apps/factory-ui: only for `--ui remote` (the remote's own web UI, needs Node.js and npm there)
  | "select";          // point ~/.loxomi/lm/current at the new commit
export interface SetupStep { id: SetupStepId; description: string }

// ------------------------------------------------------------------ projects

/** One LM project (workspace) on a machine. `id` is the workspace id: sha256 of the absolute path on that machine. */
export interface ProjectView {
  id: string;
  machine: string;
  name: string;
  /** Absolute path on that machine, when known. */
  path?: string;
  /** The project's LM host answered. */
  online: boolean;
  /** Present when online. Counts from the host's own agent rows and pending lists. */
  status?: ProjectStatus;
  /** Why status is missing, when online is false or the read failed. */
  detail?: string;
}
export interface ProjectStatus {
  agents: number;
  /** Agents doing work now. */
  working: number;
  /** Agents blocked on an approval. */
  waitingApproval: number;
  /** Agents blocked on a question to the owner. */
  waitingAnswer: number;
  idle: number;
  /** Pending approvals for the owner across the project. */
  approvals: number;
  /** Owner attention needed: approvals + agents waiting for an answer. */
  needsYou: number;
  /** Open Queue tasks, or null when the host has no queue or the read failed. */
  openTasks: number | null;
}

// ------------------------------------------------------------------ machine view

/** One machine as every surface lists it. */
export interface MachineView {
  id: string;
  name: string;
  kind: "local" | "ssh";
  /** SSH machines only. */
  target?: string;
  state: MachineState;
  /** Plain sentence for the current state. */
  detail: string;
  /** ISO 8601 of the last state change, when known. */
  since?: string;
  lastError?: MachineError;
  /** null: never checked on this Mac. */
  setupNeeded: boolean | null;
  /** The last probe, when known. */
  check?: RemoteCheck;
  /** Projects on the machine. null when the machine is not connected (or could not be listed). */
  projects: ProjectView[] | null;
  /** Remote web UIs this Mac currently forwards, one per opened project. */
  open?: OpenProject[];
  lastConnectedAt?: string;
  /** SSH machines: remote project paths opened before, most recent first (MachineRecord.recentProjects). */
  recentProjects?: string[];
  /** task 120, SSH machines: how they are reached (for the detail view and the edit form). */
  address?: MachineAddress;
  ssh?: MachineSshOptions;
  /** task 120: how the current connection logged in. "password" covers keyboard-interactive codes too. Connected machines only. */
  login?: "key" | "password";
  /** task 120: the machine has LM, but an older commit than this Mac's (offer update-lm). */
  updateAvailable?: boolean;
}

/** A project opened on a remote machine. */
export interface OpenProject {
  machine: string;
  /** id is the remote workspace id: sha256 of `path` on that machine (RemoteTarget.project). */
  project: { id: string; path: string; name: string };
  /**
   * A page on this Mac that shows the project. `--ui local` (default): this Mac's LM web app
   * (http://127.0.0.1:3410/?project=<uiProject>). `--ui remote`: the remote's own web UI, forwarded.
   * `--ui none`: "" (the caller shows it, as the desktop app does in its own web app).
   */
  url: string;
  /** The same page without a project selected; "" with `--ui none`. */
  origin: string;
  /** 0 with `--ui none`. */
  localPort: number;
  /** task 120: which UI `url` is. Absent means "remote" (before task 120). */
  ui?: ConnectUi;
  /** task 120: the machine and remote workspace, for `target` routing. */
  target?: RemoteTarget;
  /** task 120: the project's id in this Mac's web app lists: remoteProjectId(machine, path). */
  uiProject?: string;
}

/**
 * Which web UI shows a remote project (task 120):
 *   local   this Mac's LM web app (`lm web`, 127.0.0.1:3410) lists it and reaches its host through the link
 *   none    nothing is started; the caller shows it in its own LM web app (the desktop app)
 *   remote  the remote's own LM web UI, forwarded (before task 120; needs Node.js 20+ and npm there)
 */
export type ConnectUi = "local" | "none" | "remote";

// ------------------------------------------------------------------ connection (CLI and in-process)

export interface ConnectOptions {
  /** Explicit confirmation for first-time setup or an update. Without it a remote that needs setup fails with setup_required. */
  setup?: boolean;
  /** Fixed local port for the forwarded web UI (`ui: "remote"` only). Default: a free port, kept for the life of the link. */
  localPort?: number;
  /** task 120: which web UI shows the project. Default "local". */
  ui?: ConnectUi;
}

export interface CloseOptions {
  /** Also stop the remote LM host and web UI this link started or attached to. Default false: remote work keeps running. */
  stopRemote?: boolean;
}

/** A live connection to one project on one machine. */
export interface Connection {
  readonly machine: MachineRecord;
  readonly project: OpenProject["project"];
  /** The forwarded remote web UI. Load it in a window or curl it. */
  readonly url: string;
  readonly localPort: number;
  /** Current state; "connected" once usable. */
  state(): MachineState;
  /** Subscribe to events; returns an unsubscribe function. Replays the latest state event on subscribe. */
  on(listener: (event: ConnectionEvent) => void): () => void;
  /** Detach. The link disconnects when no other holder or remote client keeps the machine connected. */
  /** stoppedRemote: something LM ran there was stopped (added after v1; additive). */
  close(options?: CloseOptions): Promise<{ stoppedRemote: boolean }>;
}

/** One line of `lm machines connect … --json` (NDJSON on stdout), and Connection.on events. */
export type ConnectionEvent =
  | { type: "state"; machine: string; state: MachineState; detail: string; at: string; attempt?: number }
  | { type: "check"; machine: string; check: RemoteCheck }
  | { type: "setup-required"; machine: string; check: RemoteCheck }
  | { type: "setup"; machine: string; step: SetupStepId; status: "running" | "done" | "failed"; detail?: string }
  | { type: "ready"; machine: string; open: OpenProject }
  | { type: "error"; machine: string; error: MachineError; fatal: boolean }
  | { type: "closed"; machine: string; reason: "requested" | "signal" | "stdin" | "error"; stoppedRemote: boolean }
  // task 120 (additive)
  /** Progress of the one Connect flow: connect, check, setup, start (the remote host), open. */
  | { type: "step"; machine: string; step: ConnectStepId; status: "running" | "done" | "failed" | "skipped"; detail?: string }
  /** ssh asks the owner something. Answer it with a PromptAnswer (stdin line in JSON mode). */
  | { type: "prompt"; machine: string; prompt: MachinePrompt }
  /** The prompt is over: answered, cancelled, timed out, or no longer needed. Close its dialog. */
  | { type: "prompt-closed"; machine: string; id: string; reason: "answered" | "cancelled" | "timeout" | "gone" }
  /** The login used a password: offer "Set up key login". Sent once per connection, after "connected". */
  | { type: "key-login-offer"; machine: string; keys: SshKey[]; suggested: string | null }
  /** Result of an install-key request. */
  | { type: "key-login"; machine: string; status: "running" | "done" | "failed"; key?: SshKey; detail?: string };

export type ConnectStepId = "connect" | "check" | "setup" | "start" | "open";

/**
 * One question from ssh (task 120). Never carries a secret.
 *   host-key    an unknown host key: show keyType and fingerprint; answer { trust: true } or cancel.
 *               LM answers ssh with that exact fingerprint, so a different key is refused, and ssh
 *               records the key in known_hosts only then.
 *   password    the login password (also keyboard-interactive "Password:"): answer { secret }.
 *   passphrase  a private key's passphrase (keyFile names it): answer { secret }.
 *   code        any other keyboard-interactive question (text has ssh's words): answer { secret }.
 * retry: the previous answer to the same question was wrong. A prompt waits up to 10 minutes.
 */
export interface MachinePrompt {
  id: string;
  kind: "host-key" | "password" | "passphrase" | "code";
  /** The host the question is about, as ssh named it ("lm@10.0.0.5", "[10.0.0.5]:2222"). */
  host: string;
  /** ssh's own words, for display. */
  text: string;
  keyType?: string;
  fingerprint?: string;
  keyFile?: string;
  retry?: boolean;
  at: string;
}

/**
 * Lines a caller writes to the stdin of an interactive JSON command (`--json --interactive`), one
 * JSON object per line. End of stdin still means "detach" for connect.
 *   answer        reply to a prompt: { trust: true } for host-key, { secret } otherwise
 *   cancel        refuse a prompt (ssh then fails that step: cancelled)
 *   setup         confirm (or refuse) the setup that a "setup-required" event listed; the command waits for it
 *   install-key   after key-login-offer: install `key` (a private key path from `lm machines keys`), or
 *                 create LM's own key first ({ create: true }: ~/.ssh/lm_ed25519, only with this consent)
 */
export type PromptAnswer =
  | { type: "answer"; id: string; trust?: true; secret?: string }
  | { type: "cancel"; id: string }
  | { type: "setup"; confirm: boolean }
  | { type: "install-key"; key?: string; create?: true };

// ------------------------------------------------------------------ this Mac's SSH setup (task 120)

/** One concrete Host entry from the owner's ssh config (~/.ssh/config and its Include files). */
export interface SshConfigHost {
  /** The Host word. Patterns (*, ?) and negations (!) are left out. */
  alias: string;
  /** Effective values from `ssh -G <alias>`. */
  hostName: string;
  user?: string;
  port?: number;
  proxyJump?: string;
  /** The config file that declares it, absolute. */
  file: string;
  /** The saved machine using this alias, if any. */
  saved?: string;
}

/** One SSH key pair on this Mac. Only public material. */
export interface SshKey {
  /** The private key file, absolute. */
  path: string;
  /** The .pub line ("ssh-ed25519 AAAA… comment"), safe to show and copy. */
  publicKey: string;
  type: string;          // "ED25519", "RSA", "ECDSA"
  bits: number;
  fingerprint: string;   // "SHA256:…"
  comment: string;
  /** The private key needs a passphrase (ssh will ask for it, through a prompt). */
  encrypted: boolean;
  /** LM created it (~/.ssh/lm_ed25519). */
  lm: boolean;
}

/** In-process API (Bun). The CLI is a thin layer over it. */
export interface MachinesApi {
  list(): Promise<MachineView[]>;
  add(target: string, options?: { name?: string }): Promise<MachineRecord>;
  /** Disconnects first if connected. Does not touch the remote. */
  remove(machine: string): Promise<{ removed: string }>;
  check(machine: string): Promise<RemoteCheck>;
  /** Runs the confirmed setup. `confirm` must be true. */
  setup(machine: string, confirm: true, onEvent?: (event: ConnectionEvent) => void): Promise<RemoteCheck>;
  connect(machine: string, projectPath: string, options?: ConnectOptions): Promise<Connection>;
  /** stoppedRemote: something LM ran there was stopped (added after v1; additive). */
  disconnect(machine: string, options?: CloseOptions): Promise<{ stoppedRemote: boolean }>;
  projects(machine: string): Promise<ProjectView[]>;
}

// ------------------------------------------------------------------ CLI (JSON mode)
//
// Every command accepts --json. One-shot commands print exactly one JSON value
// on stdout and exit 0, or print {"ok":false,"error":MachineError} and exit 1
// (2 for usage). Human output without --json.
//
//   lm machines list                          -> { ok:true, machines: MachineView[] }
//   lm machines add TARGET [--name NAME]      -> { ok:true, machine: MachineRecord }
//   lm machines remove NAME                   -> { ok:true, removed: id }
//   lm machines check NAME                    -> { ok:true, check: RemoteCheck }      (read-only probe)
//   lm machines setup NAME --yes              -> { ok:true, check: RemoteCheck }      (NDJSON setup events first with --json)
//   lm machines status [NAME]                 -> { ok:true, machines: MachineView[] }
//   lm machines projects NAME                 -> { ok:true, projects: ProjectView[] }
//   lm machines disconnect NAME [--stop-remote] -> { ok:true, machine: MachineView }
//   lm machines connect NAME PATH [--setup] [--port N] [--stop-remote-on-exit]
//       Stays running. With --json, one ConnectionEvent per line; "ready" carries the URL.
//       Ends on SIGTERM, SIGINT or stdin EOF with a "closed" event and exit 0.
//       A remote that needs setup, without --setup: a "setup-required" event with the
//       plan, then an "error" (setup_required, fatal) and exit 3. Show the plan, then
//       rerun with --setup to confirm. In a terminal without --json it asks instead.
//
// NAME is a machine id or name. TARGET is an ssh_config Host alias or user@host[:port].
// LM_SSH_CONFIG=<file> makes every ssh call use `-F <file>` (tests; the owner's config otherwise).
//
// Task 120 additions (all take --json):
//   lm machines hosts                         -> { ok:true, hosts: SshConfigHost[] }   (~/.ssh/config with Include files)
//   lm machines add TARGET [--name NAME] [--identity-file PATH] [--jump JUMP] [--write-ssh-config]
//       --write-ssh-config is the owner's consent to append a Host block for NAME to ~/.ssh/config
//       (backed up first to ~/.ssh/config.lm-backup-<time>; existing blocks are never rewritten).
//   lm machines edit NAME [--name NEW] [--target TARGET] [--identity-file PATH | --no-identity-file] [--jump JUMP | --no-jump]
//                                             -> { ok:true, machine: MachineRecord }   (the id never changes)
//   lm machines test NAME                     -> { ok:true, test: MachineTest }        (connects, checks, detaches)
//   lm machines keys                          -> { ok:true, keys: SshKey[], suggested: string | null }
//   lm machines key-create --yes              -> { ok:true, key: SshKey }              (~/.ssh/lm_ed25519, ed25519, no passphrase)
//   lm machines key-install NAME (--key PATH | --create) --yes
//                                             -> { ok:true, key: SshKey, verified: boolean, machine: MachineRecord }
//       Appends the public key to ~/.ssh/authorized_keys there (once), checks a key-only login works
//       (verified; false when the key was added but that login didn't work yet), and saves the key
//       as the machine's identityFile. Rides the open connection when there is one.
//   lm machines trust NAME [--fingerprint F] --yes
//       An unknown host key, when ssh itself can't ask (StrictHostKeyChecking yes): fetches the key,
//       and with --fingerprint equal to it records it in known_hosts. Without --yes: { ok:true, hostKey }.
//   lm machines replace-host-key NAME --fingerprint F --yes  -> { ok:true, backup, hostKey }
//       A changed host key, only after the owner compared the fingerprints: backs up known_hosts,
//       removes the old key for that host, and records the new one only if its fingerprint is F.
//   connect … [--ui local|none|remote] [--interactive]; test, setup, key-install, trust: [--interactive]
//       --interactive (with --json): ssh's questions arrive as "prompt" events on stdout, and the
//       caller writes PromptAnswer lines to stdin. With it, connect also waits for a {type:"setup"}
//       line after "setup-required" instead of exiting 3, and accepts {type:"install-key"} after
//       "key-login-offer". In a terminal without --json, LM asks in the terminal. Otherwise ssh
//       never asks (BatchMode): an unknown key is host_key_unknown and a needed password auth_failed.
//       --interactive commands print their events as NDJSON, then the one result line.

export const CLI_EXIT = { ok: 0, error: 1, usage: 2, setupRequired: 3 } as const;

/** `lm machines test`: what a connection attempt found (task 120). */
export interface MachineTest {
  machine: string;
  /** "connected", "setup-required" (reached, LM missing or older) or "error". */
  state: MachineState;
  login?: "key" | "password";
  check?: RemoteCheck;
  error?: MachineError;
}

export type CliResult =
  | { ok: true; machines: MachineView[] }
  | { ok: true; machine: MachineRecord | MachineView }
  | { ok: true; removed: string }
  | { ok: true; check: RemoteCheck }
  | { ok: true; projects: ProjectView[] }
  | { ok: true; hosts: SshConfigHost[] }
  | { ok: true; keys: SshKey[]; suggested: string | null }
  | { ok: true; key: SshKey; verified?: boolean; machine?: MachineRecord }
  | { ok: true; test: MachineTest }
  | { ok: true; hostKey: { host: string; keyType: string; fingerprint: string }; backup?: string; trusted?: boolean }
  | { ok: false; error: MachineError };

// ------------------------------------------------------------------ web app project lists (task 120)
//
// The LM web app (apps/factory-ui) reads its projects from a JSON object, name -> entry
// (FACTORY_PROJECTS, LM_PROJECTS_FILE, or `lm web`'s ~/.loxomi/web/projects.json). An entry is a
// local absolute path, as before, or a project on an SSH machine:
//   { "app": "/Users/me/app", "demo — lab": { "machine": "lab", "path": "/home/me/demo" } }
// A machine entry's id in the app is remoteProjectId(machine, path). The app reaches its host through
// the machine's link (POST /host on ~/.loxomi/machines/run/<machine>.sock), so the machine must be
// connected (a running `lm machines connect`), and it marks those host requests x-loxomi-remote, as
// a forwarded remote UI did.
export interface RemoteProjectEntry { machine: string; path: string }

// ------------------------------------------------------------------ REMOTE OPS (iOS, hosted web UI)
//
// Same request body and the same answers on both paths:
//   - Relay:  POST <relay>/v1/factory   Authorization: Bearer <Google ID token>, Origin: <allowed origin>
//             (owner identity bound on this Mac; `project` must be a workspace the relay serves)
//   - Direct: POST <host>/factory       Authorization: Bearer <owner token of that host>
//             (this Mac's LM host; same JSON, same NDJSON for "events")
//
// New owner ops:
//   { op:"machines", project, machine? }          -> 200 { machines: MachineView[] }   (machine: only that one)
//   { op:"machine-connect", project, machine }    -> 202 { machine: MachineView }      (async; poll "machines")
//   { op:"machine-setup", project, machine, confirm:true } -> 202 { machine: MachineView }
//   { op:"machine-disconnect", project, machine, stopRemote? } -> 200 { machine: MachineView, stoppedRemote: boolean }
//   Errors: { error, code: MachineErrorCode } with 400/404/409/503.
//
// Routing: every existing owner op (directory, new, events, detail, send, steer, stop,
// answer, resolve, approvals, approval-decide, tasks, task, task-create, task-update,
// task-message, factories, monitors, …) accepts an optional `target`. Without it the
// request goes to `project` on this Mac, exactly as before. With it, the op runs on
// that project of that machine, with the op name, the rest of the body and the
// reply shapes unchanged (bridge shapes; "events" stays NDJSON).
export interface RemoteTarget {
  /** "local" or a saved machine id. */
  machine: string;
  /** ProjectView.id on that machine. */
  project: string;
}

export const MACHINE_OPS = ["machines", "machine-connect", "machine-setup", "machine-disconnect"] as const;
export type MachineOp = (typeof MACHINE_OPS)[number];

export type MachineOpRequest =
  | { op: "machines"; project: string; machine?: string }
  | { op: "machine-connect"; project: string; machine: string }
  | { op: "machine-setup"; project: string; machine: string; confirm: true }
  | { op: "machine-disconnect"; project: string; machine: string; stopRemote?: boolean };

export type MachineOpReply =
  | { machines: MachineView[] }
  | { machine: MachineView }
  | { error: string; code: MachineErrorCode };

// ------------------------------------------------------------------ hooks (task 38: credentials)

/** Runs a command on a connected machine over the link's existing SSH connection. */
export interface RemoteExec {
  (argv: string[], options?: { stdin?: string | Uint8Array; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
}
/**
 * Called by the link after every successful (re)connect and then every `everyMs`
 * while connected. Used to deliver short-lived credentials. A hook never receives
 * the owner's SSH keys. A failure is logged and retried on the next tick; it never
 * drops the link. @provisional until task 38 agrees the hook.
 */
export interface LinkHook {
  name: string;
  everyMs?: number;
  run(context: { machine: MachineRecord; exec: RemoteExec; signal: AbortSignal }): Promise<void>;
}

// ------------------------------------------------------------------ pure helpers

const ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * Parses what the owner typed. "alias" | "user@host" | "user@host:port" | "host:port" | "[v6]:port".
 * Nothing that could be read as an ssh option (leading "-") or carries spaces, quotes or "%" passes.
 */
export function parseTarget(raw: string): MachineAddress {
  const text = raw.trim();
  const fail = (): never => { throw Object.assign(new Error("Use an ~/.ssh/config Host alias or user@host[:port]."), { code: "invalid_target" as const }); };
  if (!text || text.startsWith("-") || /[\s"'`%$\\,;]/.test(text)) fail();
  let user: string | undefined;
  let rest = text;
  const at = text.lastIndexOf("@");
  if (at >= 0) {
    user = text.slice(0, at);
    rest = text.slice(at + 1);
    if (!USER.test(user)) fail();
  }
  let host = rest;
  let port: number | undefined;
  const v6 = /^\[([0-9A-Fa-f:.]+)\](?::(\d{1,5}))?$/.exec(rest);
  if (v6) {
    host = v6[1]!;
    if (v6[2]) port = Number(v6[2]);
  } else if (rest.includes(":")) {
    const i = rest.lastIndexOf(":");
    host = rest.slice(0, i);
    if (!/^\d{1,5}$/.test(rest.slice(i + 1))) fail();
    port = Number(rest.slice(i + 1));
  }
  if (port !== undefined && (port < 1 || port > 65535)) fail();
  if (!v6 && !HOSTNAME.test(host) && !IPV4.test(host)) fail();
  if (user === undefined && port === undefined && !v6 && ALIAS.test(host)) return { kind: "alias", alias: host };
  return { kind: "address", host, ...(user ? { user } : {}), ...(port ? { port } : {}) };
}

/** The normalized text form of an address. */
export function formatTarget(a: MachineAddress): string {
  if (a.kind === "alias") return a.alias;
  const host = a.host.includes(":") ? "[" + a.host + "]" : a.host;
  return (a.user ? a.user + "@" : "") + host + (a.port ? ":" + a.port : "");
}

/** A machine id from a display name: lowercase slug, never "local". */
export function machineId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  if (!slug) throw Object.assign(new Error("Choose a name with letters or digits."), { code: "invalid_name" as const });
  return slug === LOCAL_MACHINE_ID ? "local-ssh" : slug;
}

/** A remote project's id in this Mac's web app lists (task 120): sha256 of "lm-machine\n<machine>\n<path>", hex. */
export function remoteProjectId(machine: string, path: string): string {
  return createHash("sha256").update("lm-machine\n" + machine + "\n" + path).digest("hex");
}

export function isMachineOp(op: unknown): op is MachineOp {
  return typeof op === "string" && (MACHINE_OPS as readonly string[]).includes(op);
}

/** Validates a request's `target`. undefined when absent; throws invalid_request when malformed. */
export function parseRemoteTarget(value: unknown): RemoteTarget | undefined {
  if (value === undefined) return undefined;
  const t = value as Partial<RemoteTarget> | null;
  if (!t || typeof t !== "object" || Array.isArray(t) || typeof t.machine !== "string" || typeof t.project !== "string"
    || !(t.machine === LOCAL_MACHINE_ID || /^[a-z0-9][a-z0-9-]{0,39}$/.test(t.machine)) || !/^[0-9a-f]{64}$/.test(t.project)
    || Object.keys(t).some((k) => k !== "machine" && k !== "project"))
    throw Object.assign(new Error("target must be { machine, project } with a machine id and a 64-hex project id."), { code: "invalid_request" as const });
  return { machine: t.machine, project: t.project };
}
