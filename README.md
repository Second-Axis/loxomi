# LM

LM (Loxomi) is a Mac app where a team of AI agents works on your projects, using your own Claude and Codex subscriptions. You tell the orchestrator what you need. It splits the request into tasks, hands them to agents that run Claude Code or Codex, and checks the results before it reports back.

![LM's desktop app: the user reports checkout totals that are a cent off, and the orchestrator reports the fix that the backend-lead agent made](docs/images/orchestrator-chat.png)

**[Download for Mac](../../releases/latest)** · [Build it from source](#build-it-from-source) · [Take the tour](#a-short-tour) · [Terminal and advanced use](#terminal-and-advanced-use)

For Apple silicon Macs with macOS 13 or later. You also need [Bun, Git, and Claude Code or the Codex CLI](#requirements), and a Claude or ChatGPT plan that includes one of them.

## Install the app

1. Download the `.dmg` from the [latest release](../../releases/latest), open it and drag **LM** to **Applications**. If there is no release yet, [build the app from source](#build-it-from-source).
2. Get LM's code. The app runs its agents from this folder:

   ```sh
   git clone https://github.com/Second-Axis/loxomi.git ~/LM && cd ~/LM && bun install --frozen-lockfile
   ```

3. Open LM ([the first open needs one extra step](#the-first-open)). Choose **LM › Settings…** (⌘,), then **LM checkout › Change…**, and pick the `LM` folder from step 2.

### The first open

The app is signed ad hoc. It has no Apple Developer ID signature and is not notarized, so macOS blocks a downloaded copy the first time:

1. Open LM from Applications and dismiss the warning.
2. Open **System Settings › Privacy & Security**, scroll down and click **Open Anyway**.
3. The warning comes back once. Confirm that you want to open LM. After that, it opens normally.

Do this only for a copy you downloaded from this repository's releases page. An app you build yourself opens without it.

### Build it from source

This needs Node.js 22 or later as well. It gets the code, installs the dependencies, and builds LM.app and the `.dmg`:

```sh
git clone https://github.com/Second-Axis/loxomi.git ~/LM && cd ~/LM && bun install --frozen-lockfile &&
  (cd apps/factory-ui && npm ci --workspaces=false) &&
  (cd apps/desktop && npm ci && bun scripts/build.ts --package && open out/LM-darwin-arm64/LM.app)
```

After the first build, `bun scripts/build.ts --package` in `apps/desktop` is enough. An app you build already knows its LM folder, so you can skip the Settings step.

## First run

1. **Open a project.** Click **Open Folder…** and choose your project's folder. LM starts the project's host and opens it in its own window.

   ![The Projects list in LM's home window, with the acme-web project open](docs/images/open-project.png)

2. **Connect an account.** In the project window, open **Settings › Accounts**. Choose **Sign in with Claude**, or **Connect** under Codex. If you already use `codex login` on this Mac, LM finds that account by itself.
3. **Let the setup agent start.** A new team has an orchestrator and a setup agent. Within about 10 seconds of your first account, the setup agent starts to study the project and your past Claude Code and Codex sessions in it, then creates the agents the project needs.
4. **Ask for something.** Select **orchestrator** and type a request, such as "Find out why the tests fail and fix it."

Quitting the app leaves the agents running. To stop a project's agents, choose **Stop Host** in the Projects list.

## A short tour

The screenshots show a demo project with made-up data.

**Your project.** The orchestrator is pinned at the top of the sidebar, with the other agents below it. Anything that waits on you appears above the conversation.

![The acme-web project: the agents in the sidebar, one working and one that needs approval, and a Waiting on you card above the orchestrator's conversation](docs/images/project-home.png)

**The Queue.** Work you ask for becomes tasks, each with an owner, a status and a full history. Tasks that need an answer from you are marked **Needs you**.

![The Queue board with Queued, In progress and Blocked columns](docs/images/queue.png)

**Agents at work.** Open any agent to read its conversation, see its current job and its progress, or send it a message.

![The ci-management agent's page with its current task and two progress notes](docs/images/agent-working.png)

**Approvals.** When an agent needs your decision, you see the exact command and where it runs. You approve or deny that one action.

![An approval card for a git push, with Deny and Approve once buttons](docs/images/approval.png)

**Models.** Pick a model for each conversation, or leave it on **Auto** so LM can switch between Claude and Codex when one has no capacity.

![The model picker open above the message box, with Auto selected and a list of Claude models](docs/images/model-picker.png)

**Accounts and usage.** Connect more than one Claude or Codex account, and see how much of each is left and when it resets.

![Settings, Accounts tab: two Claude Code accounts and one Codex account with bars for their 5-hour and weekly limits](docs/images/accounts.png)

**Your Mac's load.** The sidebar shows each agent's state, and the CPU and memory in use on the computer that runs the agents.

<img src="docs/images/sidebar.png" width="272" alt="The sidebar with the agents' states, and CPU and RAM meters at the bottom">

The app also runs projects on other computers over SSH, from **Machines**. See [the desktop app](apps/desktop/README.md) for everything it does.

## Terminal and advanced use

LM also runs without the app, from the `lm` command and a local web app. The sections below cover the command line, how LM works, accounts, SSH machines, remote access, the iOS app and troubleshooting. Agents work under your approval rules, contracts and role limits, share memory and a durable ledger, and you can reach them from a browser, the terminal, the Mac app or an iPhone, alone or with teammates.

### Requirements

| Need | Details |
| --- | --- |
| Host computer | macOS. Linux computers and other Macs can run LM projects as [SSH machines](#ssh-machines) driven from your Mac. |
| Bun | 1.3 or later |
| Git | Any recent version |
| Node.js | 22 or later, with npm. Needed for `lm web` and to build the desktop app. A downloaded app doesn't need it. |
| Agent CLIs | Claude Code, the Codex CLI, or both |
| Subscriptions | A Claude plan that includes Claude Code, a ChatGPT plan that includes Codex, or both. LM runs agents on subscriptions and does not use API keys. |

Install the tools with their official installers if you don't have them yet:

```sh
curl -fsSL https://bun.sh/install | bash          # Bun
curl -fsSL https://claude.ai/install.sh | bash    # Claude Code
npm install -g @openai/codex                      # Codex CLI
```

Claude Code needs no login of its own. LM gives it the credentials of the Claude account it picks for each turn. Codex can use your existing `codex login`, or accounts you add through LM.

### Install the command line

```sh
git clone https://github.com/Second-Axis/loxomi.git loxomi
cd loxomi
bun install --frozen-lockfile
(cd apps/factory-ui && npm ci --workspaces=false)
```

The last line installs the web app's dependencies. LM never installs them by itself.

Put the `lm` command on your PATH. The launcher follows symlinks, so a link to the checkout works:

```sh
mkdir -p ~/.local/bin
ln -sf "$PWD/loxomi" ~/.local/bin/lm
lm --help
```

If `lm` is not found, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile. You can also run `./loxomi` from the checkout. `loxomi` and `lm` are the same program.

### First run from the terminal

LM works on one project folder at a time. Each folder you start it in becomes a workspace with its own team, task queue and conversations.

#### 1. Choose models (optional)

LM picks the new team's models from the accounts the host can use. With only Claude accounts, every agent runs Claude Opus 5.6. With only Codex, including your existing `codex login`, every agent runs GPT-6.3-Astra. With both, the orchestrator runs on Codex and the other agents run on Claude. If no account is connected at the first start, the team switches to the models of the first account you connect, unless you changed them first.

To choose the models yourself, initialize the workspace before the first start:

```sh
cd ~/src/my-project
lm factory init --all claude-opus-5-6   # every agent on Claude Opus 5.6
# or
lm factory init                         # review the recommended models and change any of them
```

`lm factory inspect` shows the models the team uses.

#### 2. Start the host

```sh
cd ~/src/my-project
lm agents start
```

```text
New team created. It studies this project first and then sets up the agents it needs.
Loxomi agent host is running.
```

The first line appears only when this start creates the team. After `lm factory init` you see only the second. The host runs in the background on `127.0.0.1` and makes no model calls while idle. A new team has an orchestrator and a setup agent, and the setup agent gets one task right away: study the project and your past Claude Code and Codex sessions in it, then create the standing agents the project needs.

#### 3. Open the web app

```sh
lm web start
```

Open http://127.0.0.1:3410. The workspace picker lists every project where you ran `lm agents start`. **Add project** shows how to add another.

#### 4. Connect your accounts

Open **Settings › Accounts**.

- **Claude:** choose **Sign in with Claude**, give the account a name, then start the sign-in. Finish on Claude's page and it returns to LM, or paste the code Claude shows.
- **Codex:** a ChatGPT login you already made with `codex login` is used automatically. Choose **Connect a Codex account** to add another one.

This step needs a real Claude or ChatGPT login. Until an account is connected, every turn stops with `No matching subscription available`.

If the host started before any account was connected, **Queue** shows the setup task as blocked with "Waiting for an account". It starts by itself within about 10 seconds of connecting one.

#### 5. Send your first request

Select **orchestrator** and type a request, for example:

```text
Find out why the tests fail and fix it.
```

From the terminal, the same works with:

```sh
lm send orchestrator "Find out why the tests fail and fix it"
lm attach orchestrator      # live conversation in the terminal; Ctrl-D detaches, the host keeps running
```

#### 6. Watch the agents work

- **Queue** shows every task, who owns it, its status and its history.
- The sidebar lists the agents. Open one to read its conversation.
- Requests for your approval appear in the agent's conversation and in the orchestrator's chat.
- `lm agents list` shows each agent, its wake mode and whether it is running.

Stop the host when you are done. Completed changes stay on disk.

```sh
lm agents stop
```

### Core concepts

**Orchestrator and workers.** The orchestrator owns your requests. It answers questions directly and turns real work into tasks. The host gives each task a worker in a clean conversation, running Claude Code or Codex with their own tools. A worker reports back, and the orchestrator checks the result against your request before it tells you the work is done.

**Task queue.** Each workspace has one shared queue. A task keeps the verbatim request, its owner, status (`queued`, `in_progress`, `blocked`, `in_review`, `done`), notes, results and full history. Tasks survive restarts. See [the task queue](docs/factory-task-queue.md).

**Standing agents and monitors.** The setup agent creates long-lived agents only for responsibilities that last, such as a recurring check or an area of the code that keeps coming back. A monitor wakes an agent on a schedule, from every minute to every 30 days. Monitors take effect on the running host within seconds and need no restart. Every two weeks the setup agent reviews the team. See [the Factory](docs/factory.md), [monitors](docs/monitors.md) and [the team template](templates/software-factory/README.md).

**Approvals and policy.** Agents run Claude Code in its auto mode and Codex with your Codex sandbox and approval settings, so routine work inside a task runs without prompts. When either CLI needs a decision, LM sends it to you as an approval request, and you approve or deny that one action. A force push to `main` always asks. Role limits apply on top: a review-only agent cannot edit files. LM's own shell tool runs in the macOS sandbox with a temporary home and no access to your credentials. `lm config show` prints the approval settings a new host loads. See [permissions](docs/LOXOMI.md#permissions-and-existing-roles).

**Memory and project rules.** Agents save and search memory across sessions. Personal memory lives in `~/.loxomi/memory.db`, and `lm memory list` shows it. Every agent follows the project's `AGENTS.md` and `CLAUDE.md`, whichever CLI it runs on. Skills are folders with a `SKILL.md`: personal ones in `~/.loxomi/skills/`, project ones in `.secondaxis/skills/`.

**Contracts.** A contract binds terms to a tool: how an email must read, or what a command must never contain. A `sign` contract makes the agent read and restate the terms before the tool unlocks, `inject` delivers the terms at the moment of use, and `verify` checks every call and rejects violations. Personal contracts go in `~/.loxomi/contracts.json` and project contracts in `.secondaxis/contracts.json`. See [the engine reference](docs/LEGACY-ENGINE.md#intent-and-contracts).

**Worktrees.** A worker that changes code creates its own Git worktree under the project's ignored `.worktrees/` folder, so parallel workers never edit the same checkout. It reports the branch and commits back with its result.

**Ledger.** Every message, tool call, approval and result is recorded in `~/.loxomi/sessions.db`. Agents can look up earlier sessions, and `lm monitor` shows what every session is doing.

### Accounts

LM routes each turn to one of your subscriptions that can run the agent's model. It spreads new work across accounts by reported usage and moves to another eligible account when one runs out. `lm accounts list` shows accounts, models and usage.

| Account | How to add it |
| --- | --- |
| Claude | **Settings › Accounts › Sign in with Claude**. Finish on Claude's page, or paste the code. You can sign in more than one Claude account. |
| Claude, advanced | A setup token, for headless or CI use or a machine that can't open the sign-in page. Run `claude setup-token`, then `lm accounts setup`. It asks for a name, tags and the token, which you paste at a hidden prompt. |
| Codex | Your existing `codex login` (shown as `codex-local`), **Settings › Accounts › Connect a Codex account**, or `lm accounts add codex`. |

Useful account commands:

```sh
lm accounts list                    # routing, models and usage
lm accounts prefer codex            # try Codex first where either provider can run
lm accounts tag NAME work,client-a  # tag an account
lm agents start --tags work         # keep this workspace on accounts tagged "work"
```

Without a tag filter, any connected account can receive a workspace's conversation and project data. Use tags to keep sensitive work within one group of accounts.

**Teammates.** In **Settings › Teammates** an owner or admin adds a member and gives them a one-time enrollment code. Work a member starts runs only on that member's own subscriptions, and only when the owner sets the Factory's capacity to `team`. Your accounts are never lent to anyone. See [Factory team capacity](docs/factory-team.md).

**Claude Code updates.** A running host runs `claude update` a minute after it starts and every 6 hours, when Claude Code was installed with the native installer. To opt out, add `"env": {"DISABLE_AUTOUPDATER": "1"}` to `~/.claude/settings.json`.

### Desktop app

LM.app shows the web app in native macOS windows, with recent projects, a Machines area and a menu bar. [Install the app](#install-the-app) covers the download and the build. The build is for Apple silicon, signed ad hoc and not notarized. An app you build runs LM from the checkout it was built from, and a downloaded app runs the one you choose in its Settings. Quitting the app leaves your hosts running. See [the desktop app](apps/desktop/README.md).

### SSH machines

LM runs projects on other computers over SSH. The machine needs only SSH, a POSIX shell and `tar`. LM copies Bun and itself there without sudo, after you confirm. Remote projects show up in your Mac's web app.

```sh
lm machines hosts                       # Host entries in ~/.ssh/config
lm machines add devbox                  # an ssh config alias, or user@host[:port]
lm machines connect devbox '~/src/app'  # a path on the machine: trust the key, sign in, set up, open
lm machines list
lm machines disconnect devbox
```

LM always verifies host keys and never saves passwords. The desktop app runs the same flow from **Machines**. See [remote machines](docs/REMOTE-MACHINES.md).

### Remote access

Remote access lets you and invited teammates reach a Mac's LM from a phone or another computer. Your Mac makes an outbound connection to a small relay you run, and a static hosted page talks to that relay. People sign in with Google Workspace accounts on your domain, and teammates pair once with an enrollment code. The local web app stays on loopback, and the owner's token never leaves the Mac.

You deploy the relay and the hosted page yourself, at addresses such as `https://relay.<your-domain>`. Then turn it on in **Settings › Remote access**. See [remote access](docs/REMOTE-HOSTING.md) for the parameters, security properties and deployment steps.

### iOS app

The iPhone and iPad app shows your machines and projects, the agent conversations, the task queue and approvals. It connects directly to a host on your network or through remote access. It needs Xcode 27 and [XcodeGen](https://github.com/yonaskolb/XcodeGen).

```sh
cd apps/ios
xcodegen generate
xcodebuild -project LM.xcodeproj -scheme LM -destination 'platform=iOS Simulator,name=iPhone 17' build
```

For a device build, set `DEVELOPMENT_TEAM` and the bundle identifiers in `apps/ios/project.yml` to your own Apple team first. See [the iOS app](apps/ios/README.md).

### Common commands

Run these from the project folder.

| Command | What it does |
| --- | --- |
| `lm agents start` | Start this workspace's host (creates the team on first start) |
| `lm agents stop` | Interrupt all work and stop the host |
| `lm agents list` | Agents, wake modes and state |
| `lm agents status` | Full status as JSON, including task counts |
| `lm web start` / `status` / `stop` | The web app on http://127.0.0.1:3410 |
| `lm send orchestrator "…"` | Send a request without attaching |
| `lm attach orchestrator` | Join the orchestrator's conversation in the terminal |
| `lm agents prompt NAME` | Show or change one agent's instructions |
| `lm factory init` / `inspect` | Choose or check the team's models |
| `lm accounts list` | Accounts, routing and usage |
| `lm machines list` | This Mac and your SSH machines |
| `lm monitor` | What every session is doing right now |
| `lm agents install` | Keep the host running as a macOS login service |
| `lm agents reset --all` | Back up and reset this workspace's agents |
| `lm` | A single-agent chat in this folder, without the team |

`lm --help` lists the commands, and `lm agents --help` covers agent management.

### Troubleshooting

| Symptom | Fix |
| --- | --- |
| `No matching subscription available` | Connect an account in **Settings › Accounts**, then check `lm accounts list`. If you have only one provider, make sure the team uses its models (`lm factory inspect`, see [step 1](#1-choose-models-optional)). |
| The setup task is blocked with "Waiting for an account" | No account the setup agent can run on is connected yet. Connect one in **Settings › Accounts**. The task starts by itself. |
| The setup task is blocked with "Initial delivery failed" | Its first turn failed. Open the setup agent's conversation to see why, fix it, then open **Queue**, select the task and choose **Retry task**. |
| `lm web start` says the Factory UI dependencies are missing | Run `npm ci --workspaces=false` in `apps/factory-ui` of your LM checkout. |
| `lm web start` says another process listens on port 3410 | The web app always uses port 3410. Stop the other program and try again. LM never stops a process it did not start. |
| `Host did not become ready` | Run `lm serve --agents` in the project folder to see the host's output in the foreground. |
| The host still runs old code after you pull | Run `lm agents stop && lm agents start`. A running host keeps the code it started with. |

LM keeps its state in `~/.loxomi`: accounts, the ledger, each workspace's agents and queue under `agents/`, and logs.

## Documentation

| Document | Covers |
| --- | --- |
| [docs/LOXOMI.md](docs/LOXOMI.md) | The full guide: accounts, Auto mode, terminal controls, persistent agents, permissions, sandbox and network |
| [docs/factory.md](docs/factory.md) | The Factory: roles, execution modes, setup and standing agents |
| [docs/factory-task-queue.md](docs/factory-task-queue.md) | The shared task queue and its HTTP API |
| [docs/factory-team.md](docs/factory-team.md) | Teammates, roles and subscription capacity |
| [docs/monitors.md](docs/monitors.md) | Scheduled agent wakeups |
| [templates/software-factory/README.md](templates/software-factory/README.md) | The starting team and how to customize it |
| [docs/REMOTE-MACHINES.md](docs/REMOTE-MACHINES.md) | SSH machines |
| [docs/REMOTE-HOSTING.md](docs/REMOTE-HOSTING.md) | Remote access: relay, hosted page and connector |
| [apps/desktop/README.md](apps/desktop/README.md) | The macOS desktop app |
| [apps/ios/README.md](apps/ios/README.md) | The iOS app |
| [apps/factory-ui/README.md](apps/factory-ui/README.md) | The web app |
| [docs/LEGACY-ENGINE.md](docs/LEGACY-ENGINE.md) | The original engine (`--mode legacy`): skills, MCP servers, the integration gateway and contracts |
| [docs/DESIGN.md](docs/DESIGN.md) | Architecture |
| [docs/TESTING.md](docs/TESTING.md) | Test architecture. Run the suite with `bun test packages` and `bun run typecheck`. |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Working on LM: running every test suite, the prerequisites some tests need, and the fixed ports |

## License

Loxomi is source-available under the MIT + NO CLAUDE License (MITNC-1.0); the full text is in [`LICENSE`](LICENSE). Its SPDX identifier is `LicenseRef-MITNC-1.0`. Third-party dependencies keep their own licenses.

Notices for bundled third-party code (shadcn/ui components and Lucide icons) are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
