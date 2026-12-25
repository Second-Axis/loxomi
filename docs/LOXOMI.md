# Running Loxomi

Run `./loxomi` in a Bun checkout, or link that file into your PATH as `loxomi`. Start it from the directory you want the agent to work in. The launcher disables Bun’s automatic project dotenv loading and creates private files by default.

## Codex CLI

Loxomi uses `~/.loxomi/runtime/node_modules/.bin/codex` for login, account checks and model requests when it exists. Otherwise it uses `codex` on the shell's PATH. To update the private CLI independently of the desktop app or global npm installation, run these commands.

```sh
npm install --prefix "$HOME/.loxomi/runtime" --no-save --no-package-lock --include=optional --ignore-scripts @openai/codex@latest
"$HOME/.loxomi/runtime/node_modules/.bin/codex" --version
```

The CLI version and preferred model are separate settings. Use `lm accounts list` to check model order.

## Accounts and Auto mode

```sh
loxomi accounts setup
loxomi accounts add codex
loxomi accounts list
loxomi accounts tag work-1 work,coding
loxomi accounts prefer claude
loxomi accounts model codex default
loxomi accounts model claude default
```

The setup wizard accepts multiple Claude Code setup tokens at hidden prompts. Each login gets a unique name, an encrypted file under `~/.loxomi/accounts`, and a random AES-GCM key in the macOS Keychain. The file name and tags are public metadata, so use labels you are comfortable sharing with viewers. Never put tokens in arguments, tags or messages. Codex device logins have separate private homes. A signed-in ChatGPT subscription in the default Codex home is available as `codex-local`. Use `accounts tag codex-local TAGS` to replace its tags.

Auto picks the preferred provider first, initially Claude. It keeps a working session on its current account and uses the lowest reported utilization for new sessions, breaking ties in enrollment order. Missing utilization counts as unknown and is tried like an unused account. A quota warning at 90% prepares a checkpoint. On exhaustion it tries other eligible accounts of that provider, then the other provider. Exhausted accounts rest until the reported reset, or five minutes if none is available. Each eligible account is tried at most once per routing pass. An invalid login can also move a job to another eligible account. Unexpected failures like a broken connection stop the turn so uncertain effects are not automatically retried.

```sh
loxomi
loxomi -c
loxomi --prefer codex
loxomi --tags work,coding
loxomi --account work-1
loxomi --mode claude
loxomi --mode codex --codex-model MODEL_ID
loxomi run -p "Explain this project’s tests"
loxomi monitor
```

Use `--tags` to restrict **all** attempts to accounts carrying every requested tag. With no filter, every registered account, including the local ChatGPT login, is eligible to receive conversation context and project data. Use a filter for work that must stay in a particular organization. A pin restricts the job to one account. A provider mode restricts it to one provider. Auto never falls through to paid API credentials. The earlier provider loop remains available through `--mode legacy`, which uses the legacy engine's own configuration and storage (see [LEGACY-ENGINE.md](LEGACY-ENGINE.md)).

`loxomi accounts model codex MODEL_ID ALTERNATE_ID default` tries those models in order for new threads. The final word selects the subscription's advertised default. Model fallback only happens after an explicit unsupported-model error before any tool call or reply. Set `--codex-model` to require one model. Selection and rejection are visible in the ledger. Native resume uses the last successful model. Use `--claude-model` to choose the Claude model.

## Terminal controls

The local `lm` shortcut runs `loxomi`. Use `lm --help` for the command guide. Both `lm` and `lm attach orchestrator` keep the input area separate from the transcript. Use **Enter** to send, **Ctrl J** for a new line and **↑ / ↓** to recall earlier prompts. A terminal that supports bracketed paste lets you edit multiline text before sending. **Ctrl D** on an empty input detaches the client. The background host stays up.

Tool activity is compact by default in both `lm` and `lm attach`. Consecutive similar calls form one group, shown live in the working line, for example `Edited 4 files · 9 changes`, `Read 3 files` or `Ran 2 commands`. When the agent replies, asks a question, requests approval or ends the turn, the group is printed as a single row. Repeated edits to one file count as changes to that file. Errors and denials print immediately with the tool and its target. An interrupted turn marks unfinished calls as `interrupted`. Every call and result stays in the session ledger. Set `SECONDAXIS_TOOL_ROWS=full` before starting `lm` or `lm attach` to show one row per call and result. `lm run` keeps full rows.

The input editor supports macOS text editing. Shortcuts act on the current line of a multiline draft and leave the other lines alone.

| Action | Keys | Bytes accepted |
| --- | --- | --- |
| Delete the current line | **⌘ ⌫**, **Ctrl U** | `^U`, kitty `CSI 127;9u` |
| Delete the previous word | **⌥ ⌫**, **Ctrl W** | `ESC DEL`, `ESC BS`, `^W`, kitty `CSI 127;3u` / `127;5u` |
| Delete the next word | **⌥ fn ⌫**, **Alt D** | `ESC d`, `CSI 3;3~`, `CSI 3;5~` |
| Previous / next word | **⌥ ← / →** | `ESC b` / `ESC f`, `CSI 1;3D/C`, `CSI 1;5D/C`, `CSI 1;9D/C`, `ESC ESC [D/C` |
| Start / end of line | **⌘ ← / →**, **Ctrl A / E**, Home / End | `^A` / `^E`, `CSI H/F`, `CSI 1~/4~`, `CSI 7~/8~`, `SS3 H/F` |
| Delete to end of line | **Ctrl K** | `^K` |

Command keys reach the editor only when the terminal forwards them. Loxomi never changes terminal settings.

- **iTerm2:** choose Settings → Profiles → Keys → Key Mappings → Presets → *Natural Text Editing*. ⌘ ⌫ then sends `^U` and ⌥ keys send word movements.
- **Ghostty:** ⌘ ⌫, ⌘ ← and ⌘ → send `^U`, `^A` and `^E` by default. Set `macos-option-as-alt = true` for ⌥ shortcuts.
- **Terminal.app:** ⌘ ⌫ and ⌘ ← / → are reserved by the app. Use **Ctrl U**, **Ctrl A** and **Ctrl E**. Enable Settings → Profiles → Keyboard → *Use Option as Meta key* for ⌥ ⌫ and ⌥ ← / →.
- **kitty and WezTerm:** map ⌘ ⌫ to send `\x15`, for example `map cmd+backspace send_text all \x15` in kitty. Enable Option as Alt for ⌥ shortcuts.

Plain Backspace, history, paste, **Enter** to steer and a lone **Esc** to interrupt behave as before. **Ctrl C** still clears the whole draft.

Type `/model` in `lm attach orchestrator` or a local `lm` chat. Choose with the arrow keys and Enter, or press Esc to cancel. Each row shows the model's real name and the exact ID the engine is given, for example Claude Opus 5.6 `claude-opus-5-6`. Typing part of a name filters the list. Direct commands take a value or an ID: `/model claude-opus-5-6`, `/model claude-fable-5-2`, `/model gpt-6.3-astra` or `/model auto`. The older values `astra-6.3`, `astra-6.2` and `sol-6.2` still work and keep their models. A Claude name without a version, such as `opus`, is the newest model of that family that this host knows. LM saves and shows the exact model, for example `claude-opus-5-6`. The same holds for `lm factory init`, a team file written by hand and the model for Auto. For Claude Opus 5.5, use `claude-opus-5-5`. A chat that chose Claude Opus 5.5 in an older LM keeps it. Only the subscription owner can change the selection. Opening the picker makes no model call.

The list comes from the engines. Each host start, and each Claude Code update the host runs, asks Claude Code (its `initialize` reply) and Codex (`model/list`) which models they offer. Each CLI runs in an empty temporary home, with no sign-in and no model call. The result is cached in `~/.loxomi/model-catalog.json` and read again when the CLI binary changes or the cache is a day old. A Claude Code or Codex update therefore brings its new models with no Loxomi change. Codex models it marks as superseded are left out. If a probe fails, the picker offers the saved values plus Claude Opus 5.6 and Claude Fable 5.2. A model saved on a chat or a team stays usable after its engine stops listing it. In the web UI, Auto names what it runs on this host: the routing order, with each engine's configured model or its own default.

The choice applies to the next turn in this conversation, survives reattachment and leaves other agents alone. A parallel stream inherits the selection at its fork and can then change independently. A manual selection fixes the provider and model while keeping the host's tags, account restrictions and same-provider account rotation. Use `/model auto` to restore the host's normal routing and fallback order. A change of model configuration starts a fresh provider thread with a checkpoint and access to the original transcript. An in-flight action keeps its existing approval.

Use `/effort` to see the current choice. Effort is one setting for Claude and Codex: `/effort high`, `/effort xhigh`, `/effort max` or `/effort ultra` (Ultra Code). It applies from the next turn on whichever engine runs it, and it persists across restarts and model switches. Ultra Code sends `--effort ultracode` to Claude Code, which turns on Ultracode orchestration at xhigh effort (Claude Code 2.1.203 or later), and `ultra` to Codex where the selected model offers it. When the engine or model can't run the choice, the turn stops with code `effort_unsupported` and a reason. Nothing runs at a different level, and your choice is kept. A Factory agent uses the Factory default, xhigh unless the owner sets another with `/effort @* <choice>`, until you pick one. Agent settings saved by older versions show as "older setting" and run as xhigh until you pick one. Any other chat sends no effort level, so each provider uses its own default, until you pick one or start the host with `--effort`. A level such a chat saved with an older version keeps running as before. If that older level is one of the four choices and the model can't run it, the turn stops with `effort_unsupported` instead of running without a level. `/effort default` clears the choice. Images are held in memory for the turn. Resend an interrupted image request after a host restart.

Files attached to a chat message are stored by the host in a private folder for that conversation, outside the workspace. The agent sees each file's name, type, size and id. It reads a file in chunks with the `attachment` tool, or saves a copy into the workspace with `saveAs`, which never overwrites. Files are removed 30 days after upload, when the conversation is deleted or reset, or 10 minutes after a send that was withdrawn or never delivered. Chunks an agent has read are recorded in the conversation history like any tool result, so that content stays in the history after the file itself is removed.

The footer shows the active model, account and latest context utilization when the provider reports it. Context measures the current conversation window. Subscription usage appears under `lm accounts list`. Type `/agents` in chat or a local attachment to check the roster, or run `lm agents list` in the workspace. Use `lm agents list --json` for scripts. Piping the list also returns JSON.

An approval card pauses the working indicator and shows the requested tool, purpose and arguments. Use **← / →** to page through long commands. Select **1** to allow once or **2** to deny, then press **Enter** to confirm. There is no default decision. **Tab** switches between the card and your draft. A draft already in progress keeps focus when a request arrives.

Claude tool requests keep their connection open during approval, with a ten-minute tool timeout. If Claude cancels a request or disconnects while it waits, the pending approval is withdrawn. Closing an attached terminal leaves the agent host running, so you can reattach to a pending request.

While a job in the Queue waits for your approval, its card is under **Needs you** with the exact call and **Approve** and **Deny**. The call itself waits up to 4 minutes. After that the agent goes on with other work, and your answer still counts once for exactly that call in the folder on the card. The coordinator hears about it after 2 minutes and can't answer it. Closing the task or giving it to another agent closes the request. An agent that asks while it has no job, for example after its own wake-up, gets a card there too, once its call has waited 2 minutes.

Claude Code's own `EnterWorktree` and `ExitWorktree` tools need no approval in work you started, if the worktree is registered with Git and lies directly under `.worktrees` in the project. Removing one follows the rules for `git worktree remove`. If Claude Code doesn't say in which folder it runs, LM asks.

Use `/approvals` to list pending requests in this session. For multiple requests, use `/approve ID` or `/deny ID` with a unique ID prefix. Text-only terminals retain these commands.

## Context and recovery

Codex and Claude Code manage their own context compaction. Loxomi displays context usage and resumes the same native session across compaction, including for queued follow-ups. If the CLI reports a context limit error, Loxomi surfaces it without replaying the request and keeps the native session ID when available. Claude's meter uses a 200,000-token estimate until model metadata is available.

Each `turn.completed` event in the ledger holds the tokens that its turn used, and `lm monitor` adds them up. For Claude Code that is its own total at the end of the turn, with its subagents on any model. A turn that is stopped or breaks off has the tokens of every message that was complete. What a subagent had written by then is counted in the session's next turn, because Claude Code reports it only there. For Codex it is the sum over every request to the model, with its helpers. Codex says nothing about a request that was cut off, so that one is missing. Older records are not corrected. Codex turns from before task 1237 (2026-12-24) hold only the last request of the turn. Claude turns from before task 1095 (2026-12-23) show far too few output tokens, because LM read a message's numbers before it was written, and too many input tokens, because it counted a message once for each of its blocks. A sum over older and newer turns mixes both.

At 90% of subscription quota, Loxomi saves a recovery checkpoint without switching sessions. When a session cannot be reused, for example after an account, provider, workspace, model or role change, Loxomi can start a new session with a handoff. A handoff contains excerpts from the original requests, recent work, files, tests and decisions. Both CLIs can use `recall_session` to look up messages and page through shortened tool output in the SQLite ledger at `~/.loxomi/sessions.db`. Check the original events and workspace before repeating an uncertain external action.

## Persistent agents

For personal coding, run `loxomi agents start --local-only`. Coding agents are Claude Code and Codex with their own tools: Claude Code uses Auto and Codex uses the selected CLI profile. The host passes the CLI's outstanding command and edit questions back to the owner. See [the self-build workflow](lm-self-build.md) for scope, activation and verification. The shell and file defaults below describe the Loxomi dispatcher.

Run these commands from the project where you want the agents to work. Each workspace has its own roster, inboxes, skills and sessions. Starting it also lists the project in the web app (`lm web open`). The host listens on loopback, stays available in the background and makes no model calls while idle.

```sh
loxomi agents start
loxomi agents list
loxomi send orchestrator "Create an on-demand review agent named test-triage. Give it a skill for explaining failed tests. Ask it to review the current diff for missing coverage."
loxomi attach orchestrator
```

The orchestrator uses [manage-agents](../packages/cli/skills/manage-agents/SKILL.md) to list, create, configure and dispatch agents during an owner conversation. Each new worker gets a private `SKILL.md`, a stable session and the host's subscription routing. Use `loxomi agents start --tags work` to limit the pool to accounts with a particular tag. Workers need no new login. A delegated assignment produces a delivery receipt and a completion report that wakes the orchestrator for a summary. Check the report for results. Acceptance alone means the job entered the inbox.

### Agent identity and messaging

Run `lm agents status` to see each role’s `agentId`. It is the role’s persistent session ID in this workspace and stays the same across restarts and model changes.

By default, any agent can message any other agent in the same workspace. Each agent knows its own name and ID. It can call `list_agents` to look up peers, then use `message` with a name or full ID in `to`. The peer directory contains names, IDs and availability. It omits private paths and webhook settings. Paused agents reject new messages.

Loxomi checks the sending session against the registry. At delivery it verifies the original sender, recipient, message text and current role permissions against the recorded assignment. A failed check stops the job before the recipient runs and increments its `failed` count. The receiver sees the verified sender’s name and ID separately from the message text, including after a handoff. An ID typed into the body cannot change the sender.

#### Links to a chat

An agent that asks you to go to another agent's chat puts a link to it in its message. The `chat_link` tool makes the link from an agent's ID or name, or from a task number, which means the chat of that task's worker. With `card: true` it links the task's Queue card. An unknown, retired or ambiguous target gives an error and no link.

A link is Markdown: `[Fix the login page](lm:chat/<agentId>)` or `[Task #12](lm:task/12)`. The ID decides where it goes. The page and the iPhone app show the chat's current name from your sidebar in place of the written words, so a link can't name one agent and open another. A click opens the chat in the same window, selects it in the sidebar and puts the cursor in the message field. Back returns to the message, the card or the post. A link only moves the view: it sends nothing and approves nothing. If the chat is gone or you can't open it, a click says so. A teammate reaches only the chats in their own sidebar. An app that doesn't know these links shows the written words as text.

Agents can reply directly with `message`. Completion receipts return to the sender. Only assignments from the orchestrator automatically wake it with a completion report. Peer messages grant no owner permissions or agent management access.

### Wake modes

| Mode | What starts a turn |
| --- | --- |
| `on-demand` (default) | An owner message or an assignment from an authorized role |
| `webhook` | A signed JSON delivery or a direct message |
| `interval` | A scheduled check every N minutes or a direct message |

Scheduled checks and report summaries use subscription quota. An interval skips missed checks while busy. A paused agent finishes its current turn, preserves its queue and rejects new direct messages and hooks until resumed. Revisions to a worker's skill apply on its next turn. The host serializes work for each role and can run different roles concurrently.

```sh
loxomi agents configure ci-agent --mode webhook
loxomi agents status
loxomi agents pause ci-agent
loxomi agents resume ci-agent
loxomi agents configure ci-agent --mode on-demand
# Or supply a worker skill yourself
loxomi agents create dependency-review --skill ./review.md --description "Review dependency updates" --access review
loxomi agents configure dependency-review --mode interval --minutes 60
loxomi attach dependency-review
```

For a webhook, find the role's local URL and private `keyFile` path in `agents status`. Use the file contents as the signing secret. POST up to 65,536 bytes of JSON with a unique `X-GitHub-Delivery` or `X-Loxomi-Delivery` ID and `X-Hub-Signature-256` set to `sha256=` followed by the lowercase hex HMAC-SHA256 of the exact request body. First acceptance returns HTTP 202, a duplicate ID returns 200, and a paused worker returns 409. The local URL stays stable across background restarts. Use `--port N` to choose another port. External delivery requires a separately configured forwarder to that specific hook. Keep the owner API private. Do not include secrets in payloads, skill files or messages.

### Lifecycle and recovery

`lm agents stop` interrupts all active agents and parallel streams in the current workspace, cancels pending approvals and questions, detaches clients and shuts down the host. It works while agents are busy. Running it again succeeds. Completed file changes stay on disk. Use **Esc** in an attached terminal to interrupt just the selected turn.

Use `lm serve --agents` for foreground diagnostics. On macOS, `lm agents install` starts a workspace login service that launchd keeps running. Stop any standalone host first. For installed services, `lm agents stop` unloads the service until the next login or `lm agents start`. The saved startup options stay in place. `lm agents uninstall` removes the service and preserves the data. It removes nothing while an agent works, or when a host is there but doesn't say whether one does. Each agent needs a running host to receive events.

Loxomi stores profiles, the queue, webhook keys and generated skills under `~/.loxomi/agents/<workspace-id>/`. The session ledger lives in `~/.loxomi/sessions.db` and the private owner connection in `~/.loxomi/servers/`. Restarting drains queued work. Turns that the stop cut off go on by themselves, once, in the same session, and messages that a busy agent had not read yet are delivered once ([details](factory-task-queue.md#after-a-restart)). Jobs that you interrupted are counted in `agents status`. Use `loxomi attach <role>` for an agent. Ordinary chat resume skips those sessions.

### Reset this workspace's agents

Run these commands from the project directory in a separate terminal. Let any work you want to finish complete first. Type `reset` at the confirmation prompt.

```sh
lm agents reset --all
lm agents start
lm attach orchestrator
```

Reset stops the host, interrupts active turns and detaches clients. It archives the workspace's agent chats, custom workers, generated skills, prompt overrides, webhook keys and queue. The next start gives each built-in or `roles.json` role a fresh ID and empty conversation. Pending approvals, jobs and per-session model and effort choices do not carry over. Recreate any custom workers and update their webhook integrations with the new keys.

For a standalone host, repeat your usual startup options such as `--default-access coding` or `--tags work`. A macOS login service keeps its installed options. Source files, accounts, policy files, shared memory, role definitions, original playbooks, ordinary chats and other workspaces are preserved.

The command prints a private backup path under `~/.loxomi/backups/agents/`. Keep it private because it can contain credentials. A manifest identifies the archived chats. Their events remain in the shared ledger for audit and disappear from session lists and resume. For unattended use, `lm agents reset --all --yes` skips the confirmation.

To restore one agent's original instructions while keeping its conversation, use `lm agents prompt NAME reset`.

### Permissions and existing roles

Run `lm config show` to see the Claude Code and Codex preferences a new
local host will load. The host reads `~/.claude/settings.json`,
`~/.claude/settings.local.json` and the top-level approval and sandbox
settings in `~/.codex/config.toml` at startup. Project Claude restrictions
apply automatically. Set `SECONDAXIS_TRUST_PROJECT_PERMISSIONS=1` at launch
to include Claude grants from a trusted project.

On macOS, local shell commands and their children run inside a Seatbelt
sandbox. They have a temporary home, a minimal environment, project and
runtime reads, and no network access. Workspace writes depend on the mode.
In workspace-write mode, the shell can stage, commit and merge local Git
changes. Existing linked worktrees keep separate indexes and HEAD files.
Git configuration, hooks and credentials are protected. Read-only sessions
cannot stage or commit changes.
A failed launch never retries outside the sandbox. Without macOS sandbox
support the owner must confirm host execution. Codex read-only mode blocks
host execution when sandboxing is unavailable.

Run `lm config show` in the workspace to check the effective approvals
settings. Loxomi handles its own tool calls for both providers.

Bash from an authorized turn runs inside the OS sandbox with no prompt and
no automatic review. That includes compound commands, builds, tests and local
checks such as a `curl` to `localhost` or `127.0.0.1`. An authorized turn is
your own, a worker's verified assignment from your turn, or verified Factory
work. These still go to you or are refused:
- explicit ask and deny rules
- files that need confirmation
- publishing, deploying or sending data off the machine
- Factory Git confirmations (a forced update of main)
- `approval_policy="untrusted"` and invalid settings
- running without the OS sandbox
- any requester without a verified task

Claude auto mode or Codex `approvals_reviewer="auto_review"` (including the
older `guardian_subagent` value) enables automatic review. A separate
request on the active subscription receives the current owner request,
proposed action and stated intent. It consumes subscription quota, has
no Loxomi tools and never resumes the conversation. Unavailable, invalid
or timed-out reviews go to the owner. Role restrictions, explicit asks,
denials, contracts and capability checks still apply. A reviewer cannot
grant network or host access. Use `approval_history` to check the latest
tool and approval events without disclosing their arguments or outputs.

The same reviewer triages a worker's action before any approval prompt is
created, when the worker runs a verified assignment from an owner turn.
It sees your original request, which the host rebuilds from your own
messages, and the action as data. It has three outcomes:

- **Allow:** clearly routine work within the task, such as reading, local
  tests, builds and ordinary edits. The action runs without a prompt.
- **Narrower approach needed:** a minor or incidental part of the task done
  in a broader or riskier form than needed, such as unrelated cleanup
  bundled with a small fix. The action does not run, no prompt is created,
  and the worker is told to use a narrower approach or report back.
- **Ask you:** ambiguous scope, substantial or architectural choices,
  destructive or irreversible effects the task may need, external effects,
  security, access or permission changes, and anything uncertain. You get
  the usual Approve once / Deny prompt.

Only actions that already passed every explicit rule reach the reviewer.
Explicit asks, denies, role limits, capability checks, imported
restrictions, the no-sandbox confirmation and pending approvals are never
re-reviewed or overridden. Without a verified owner task, a grounded tool or
a configured reviewer, the action goes to you. Review failures, timeouts and
unclear answers also go to you. Each decision is recorded as
`ext.permission.review` by `local-review`, with the decision, reason, the
reviewer that ran (`local-review` or `none`), the basis (`owner request`,
`delegated owner request` or `none`) and the requester.

An existing background host keeps its loaded code when a terminal
reattaches. To reload, run `lm agents stop && lm agents start` from the
workspace and then `lm attach orchestrator`. Stop interrupts active turns.
Preserve any custom options from the original standalone start command.

When you ask the local orchestrator to create a worker, `create_agent` runs without a second approval by default. Explicit role and policy restrictions still apply. Changing an existing worker with `configure_agent` still asks by default.

For assignments the orchestrator sends during your turn, Loxomi checks the original owner request and the dispatch receipt. The worker uses your local workspace rules for `ls`, `read`, `edit`, `write` and `bash`. If automatic review is needed, the reviewer sees the original owner request. Other tools keep their own permission checks. The worker keeps its own identity and stays inside the workspace. Reports, webhooks, timers, watcher output and older jobs without a verified request do not inherit your permissions.

The local orchestrator can use `read` and `ls` on ordinary workspace paths when the host delivers a worker report or another verified message. This permission lasts for that turn. Protected paths, explicit approval and denial rules, and separate capability checks still apply. The message grants no permission to edit files, run commands or inspect directories outside the workspace.

### Worker permission bundles

Start a local host with a coding default for new workers.

```sh
lm agents start --default-access coding
```

The same flag works with `lm agents install` for the macOS login service and `lm serve --agents` for a foreground host. The default belongs to that host. Starting an already running host leaves its settings unchanged. Without the flag, new workers default to `review`. An explicit `--access review` or `--access coding` on creation takes precedence. The orchestrator uses the same defaults. Existing workers keep their original access across restarts.

- **Coding** covers project reads, writes, edits and sandboxed development commands, including dependency installs, builds, tests and local development servers. A writable local Git sandbox supports status, diff, staging and local commits. Git credentials, hooks and configuration stay protected. See [Development network](#development-network) for exactly what the shell can reach.
- **Review** allows inspection and blocks edits, writes and arbitrary shell commands. Both bundles block stream merges.

Use `lm agents status` to check the orchestrator’s `defaultAccess` and each worker’s `access` and `permissions`. The latter shows the defaults for project edits, shell and Git on an authorized turn. Explicit read-only settings, file restrictions, role limits, approval rules and required reviews still apply. Without a supported sandbox, shell execution needs confirmation or is disabled. The provider’s own read-only runtime is separate from Loxomi’s file tools.

Only the owner can configure the orchestrator.

#### Development network

Writable macOS shell sandboxes normally receive development network access unless settings disable it or the host runs with `--benchmark`. That covers coding workers, verified owner assignments, existing coding workers after a host restart and the owner's own sessions. No setting or approval is needed. The sandbox allows:

- general outbound internet access over TCP and UDP to any host and port. That covers ordinary web and API requests (`curl`, `fetch`, `requests`), registries for `npm`, `pnpm`, `yarn`, `bun`, `pip`, `uv` and `cargo`, `git fetch`, and services on custom ports
- name resolution through the system resolver, and TLS verification through the macOS trust services. `NODE_USE_SYSTEM_CA=1` is set. `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE` from the host are passed through when they name a readable file outside the home directory's dot-folders.
- listening and connecting on loopback (`localhost`, `127.0.0.1`, `::1`) on any port. Start servers bound to loopback, for example `next dev -H 127.0.0.1` or `vite --host 127.0.0.1`. LM's own ports are closed: each registered project's host, the web app (3410), LM.app's server (3430 to 3449), other ports that the web app was opened on, and the local relay. Each command gets the current list when it starts. A host of a project that is added later is protected by its token, and a page by the owner's key.

A command can leave a server running with `&`. The tool call returns when the shell exits, even if the server keeps printing. Its output then reports the process group with `kill -- -PGID`. Running that command, or `kill PID` with the PID from `$!`, stops it. Only background processes started from the same workspace can be stopped this way. Within one command, a script or program can also stop what that command started. macOS refuses a signal to anything else. Background processes end when the host stops, including on `lm agents stop`.

These limits still apply:

- By default the real home directory, `.env` files, SSH, AWS, `.npmrc` and `.netrc` credentials, Loxomi, Claude and Codex settings and Git configuration stay unreadable. Each command gets an empty temporary `HOME`, so registry logins and package caches from your account are absent and downloads are not cached between commands. Project-local `node_modules`, virtual environments and build output persist.
- Always bind servers explicitly to `127.0.0.1` or `::1`. On some macOS versions the sandbox allows a wildcard bind and a local connection through a LAN address despite the localhost rule. A development shell cannot guarantee loopback isolation.
- Local Unix sockets other than the system resolver stay closed, including the Docker socket, `ssh-agent` and other local daemons.
- By default, publishing and deploying need the owner's approval, as do pushing, `git remote` changes, uploads with `curl` or `wget`, SSH and cloud or deployment CLIs (`vercel`, `netlify`, `wrangler`, `aws`, `gcloud`, `kubectl apply` and similar). The same applies to package scripts named `deploy`, `publish` or `release`. Force pushes are refused. An explicit allow rule, such as `Bash(git push:*)`, lets a matching command run.
- On macOS, the development sandbox can load the AWS CLI installed in `/usr/local/aws-cli`. Running `aws --version` only checks the program. Factories configured with `"aws": "local-cli"` make the local profile available read-only to owner requests, delegated work, verified follow-ups on the owner's open task assigned to that worker, and the owner's scheduled monitors. A wake-up that an agent set itself and a task that an agent started itself do not get the profile. The host checks the active delivery and task records on each turn, including after a restart. Approving a command alone does not attach a profile.
- This check reads the command line. Once a program runs, it can send project data to any internet host, so treat coding workers as having full outbound internet access.
- Explicit deny and ask rules, read-only settings, review-only workers, required reviews and peer or report boundaries are unchanged. Set `network_access = false` under `[sandbox_workspace_write]` in `~/.codex/config.toml` to turn the network off for all Loxomi shells. Invalid settings also turn it off.
- Tools installed under your home directory, such as nvm, `~/.bun` or pyenv, are unreadable in the sandbox. Use Homebrew under `/opt/homebrew` or `/usr/local`, or project-local binaries.
- Without the macOS sandbox, shell commands still need confirmation. Loxomi never falls back to unrestricted execution.
- A browser or app outside the sandbox can reach a loopback server started there. A command inside the sandbox can reach another local service only on a loopback address, and it can't reach LM's own ports.

#### Commands that act as the owner

Some `lm` commands use the owner's token or accounts, so what they do counts as done by the owner. An agent is refused when it runs one, in LM's sandbox and in the shells of Claude Code and Codex, also from a script.

| An agent may run | Refused for an agent |
| --- | --- |
| `lm agents list`, `status`, `start`, `stop`, `install`, `uninstall`, `prompt NAME show` | `lm agents create`, `configure`, `pause`, `resume`, `reset`, `prompt NAME set`, `append`, `reset` |
| `lm web status`, `start`, `stop`, `restart` | `lm web open`, `sign-out` |
| `lm accounts list` | every other `lm accounts` command |
| `lm remote local status` | `lm remote local start`, `stop` |
| `lm machines list`, `status`, `hosts`, `keys`, `test`, `check`, `projects`, `here`, `up`, `down`, `daemon`, `setup`, `connect`, `disconnect` | `lm machines add`, `edit`, `remove`, `token`, `trust`, `replace-host-key`, `key-create`, `key-install` |
| `lm factory inspect`, `upgrade` | `lm factory init` |
| `lm serve`, `gateway`, `monitor`, `memory`, `config show`, `org serve`, `org users` | `lm`, `lm chat`, `lm run`, `lm send`, `lm attach`, `lm config`, other `lm org` commands |

LM knows an agent by a mark in the environment and by the LM host above it. An LM of its own in another home folder, as tests start one, is not refused. A shell of Claude Code or Codex runs as your user, outside LM's sandbox. A program there that clears the mark and detaches itself on purpose is not recognized. It could then also read a host's token in `~/.loxomi/servers` or write a browser key of its own in `~/.loxomi/web-keys`.

#### Programs an agent can stop

`kill`, `pkill` and `killall` reach only what the agent's own job started: its servers, test hosts and headless browsers, also from an earlier command or turn. LM's hosts, the web app, LM.app, other agents and your own programs are left alone. `kill` says in one sentence why it sent no signal. `pkill` and `killall` stop the agent's own matches and say how many others matched.

In LM's sandbox, macOS itself refuses every other signal. The shells of Claude Code and Codex run as your user, so there LM puts its own three commands in front of the system's. That prevents accidents, such as a pattern that matches more than the agent meant. These ways around it remain in those shells:

- `/bin/kill`, `/usr/bin/pkill` and `/usr/bin/killall` by their full path
- a program that sends the signal itself, for example `os.kill` in Python or `process.kill` in Node
- the built-in `kill` of a script that runs with `sh` or `zsh -f`, which read no startup file
- other ways to end a program, such as `launchctl` or `osascript`

Codex's own sandbox, when it is on, refuses all signals to programs outside it.

Two things that an agent did start are left alone, because macOS doesn't show who started them: an app opened with `open`, and one of macOS's own programs or Chrome when it was started in a session of its own by a program that has ended. For the iOS simulator, use `xcrun simctl shutdown`. On Linux hosts these shells still use the system's commands.

The host reads this policy at startup. Restart it with `lm agents stop` and then `lm agents start` for the change to apply. The startup policy summary shows `writable shells: outbound internet, DNS and loopback servers` when it is active.

The built-in `orchestrator`, `ci-agent` and `pr-reviewer` read matching playbooks from `~/.claude/skills/<role>/SKILL.md` if present. Loxomi leaves these files in place. The reviewer cannot edit or write. The local orchestrator follows workspace permissions for edits and writes. With workspace-write enabled, ordinary project changes run without a confirmation per file. Add `"ask": ["edit", "write"]` to your orchestrator role to request manual confirmations. Press **Enter** to steer the selected turn with text. Codex accepts corrections at a tool boundary when supported. Claude Code and other fallback paths receive them as separate inputs after the current run. An idle agent starts a new turn. The explicit `/steer` command only targets a running turn. The orchestrator's `message` to a busy worker steers that worker's current turn the same way, without attaching. Pending messages keep their send order and stay separate from tool results. The tool answers `steering`, `submitted` (idle worker, new turn) or `queued` (earlier jobs are waiting). A steered message stays durable until the turn takes it. If the turn completes or is interrupted first, it is queued for the worker's next turn and delivered once. It keeps the orchestrator's name and agentId, does not change who requested the worker's turn, and grants no approval or permission. Messages between other agents, worker reports and webhook events are queued as before. When a worker waits for your approval, the orchestrator chat shows the same **Approve once** / **Deny** prompt you would see attached to the worker, with a redacted preview. `/approve` and `/deny` work there too. At the same moment the host notifies the orchestrator. A busy orchestrator gets the notice in its current turn, and an idle one starts a turn. Notices are deduplicated and skipped once the approval is no longer waiting. `agents status` and `list_agents` show `waitingApproval` per worker. The orchestrator's `pending_approvals` lists each live request with worker, agentId, stream, approval ID, age, tool, reason and a redacted preview. Its `resolve_approval` applies a decision only when your own message in the orchestrator chat, sent after the request, approves or denies that exact approval ID, for example `approve 01M…`. The host finds and checks that message itself. Negated, mixed or multi-ID messages, worker text, reports, earlier approvals and the orchestrator's judgment never count. The decision applies once, is recorded as `ext.approval.applied` in both sessions, and every attached client updates. Interrupting the worker withdraws the prompt. After a host restart, prompts whose call no longer waits are marked stale. Press **Esc** to interrupt the selected turn, including a pending approval or question. Completed actions remain in place. Use `/approvals`, `/approve` or `/deny` to handle confirmations. Subscription invitations grant viewing access. A restarted host cannot resume a dead CLI call.

### Project rules

Every agent works under the project's `AGENTS.md` and `CLAUDE.md`, whichever CLI it runs on. Claude Code reads only `CLAUDE.md` by itself and Codex only `AGENTS.md`, so LM gives each one the file it does not read. Files in parent folders count too. The files are read again every turn, so an edit applies from an agent's next turn without a restart.

To keep one file for LM, plain Claude Code and plain Codex, write the rules in `AGENTS.md` and make `CLAUDE.md` a single line:

```
@AGENTS.md
```

Anything only Claude Code needs can follow that line. Rules for one agent go in its own instructions, described next. `FACTORY.md` in the Factory folder holds rules for the whole agent team in one workspace.

### Owner instructions per agent

Use `lm agents prompt` to write or add to an agent's instructions in this workspace. It works for built-in roles, roles from `roles.json` and workers you created. The agent host must be running, and only your owner connection can make changes. Agents, peers, worker reports and webhooks cannot.

```
lm agents prompt orchestrator                       # show source, revision and the effective instructions
lm agents prompt orchestrator --json
lm agents prompt orchestrator append --file notes.md
lm agents prompt orchestrator set --text "Delegate implementation to workers by default."
pbpaste | lm agents prompt orchestrator set -      # multiline text from standard input
lm agents prompt orchestrator reset                 # back to the original playbook
lm agents prompt orchestrator set --file new.md --if-revision 3
```

`set` replaces the agent's playbook text with yours. `append` adds yours after the current text: after the original playbook, or after your earlier text. `reset` restores the original. The original file is never modified. The playbook comes from the `roles.json` `playbook` path, the worker's stored skill, or `~/.claude/skills/<role>/SKILL.md`, in that order. Your text only changes that playbook section. Loxomi's identity, authority, permission and workspace rules, and the orchestrator's management guide, are always included and cannot be replaced. Text cannot grant permissions, change policy or approve anything.

Changes apply from the agent's next turn on both Claude Code and Codex, and survive host restarts. Each change starts a fresh native session with a handoff, so a resumed engine session never keeps older instructions. In a [Factory](factory.md#instructions-and-lms-line-about-a-turn) the conversation goes on with the new text. Every change increases the revision, including `reset`. `--if-revision N` refuses to apply if someone changed it since you looked. The previous version is kept in the workspace's agent database. Text containing what looks like an API key, access token or private key is refused. Keep other secrets out of prompts.

Loxomi exposes its tools to Claude through a short-lived authenticated loopback MCP endpoint and to Codex through dynamic tools with the native environment restricted. Role checks cover Loxomi tools. The shell uses the local execution policy described above.

Claude Code agents also load your own MCP servers, such as a Playwright server in `~/.claude.json`. Each agent starts Claude Code with `PLAYWRIGHT_MCP_HEADLESS=1` and `PLAYWRIGHT_MCP_ISOLATED=1`, so a Playwright MCP browser opens no window on your screen and each agent gets its own in-memory profile. Parallel agents then never get "Browser is already in use". A server's own `env` entry still overrides these. To see agents' browsers, start the host with `LOXOMI_PLAYWRIGHT_HEADED=1 loxomi agents start`. For the login service, run `LOXOMI_PLAYWRIGHT_HEADED=1 loxomi agents install`. Browsers stay isolated either way. Your own Claude Code sessions are unchanged.

An optional `~/.loxomi/roles.json` replaces the built-in roster. Include an `orchestrator` entry to retain worker management. Each role requires `accepts`, `ask` and `deny` arrays. Set `"accepts": ["*"]` to receive messages from every other registered agent, or list specific sender names. An empty list blocks incoming peer messages. Existing custom restrictions still apply.

```json
{
  "orchestrator": {"accepts": ["*"], "ask": [], "deny": []},
  "review": {
    "accepts": ["*"],
    "ask": [],
    "deny": ["edit", "write", "merge_stream"],
    "playbook": "/absolute/path/to/SKILL.md",
    "watch": ["/absolute/path/to/watch-script"]
  }
}
```

Add `--watch-agents` to the host command to run configured watch commands. Each nonempty stdout line sends an observation to that role. Keep watcher output free of credentials. There are no preconfigured live repository watchers. Watch commands apply only to a `roles.json` roster. A Factory workspace builds its roster from the Factory and ignores `roles.json`, so its agents never get a watch command. For a recurring check in a Factory, use a [monitor](monitors.md), from every minute to every 30 days. Monitors apply on the running host with no restart.
