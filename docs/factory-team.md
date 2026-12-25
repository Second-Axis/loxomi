# Factory team capacity

A loaded Factory has human members, and its capacity is subscriptions only. Every job runs on a Claude or Codex subscription of the person it runs for, or on one that its holder [shares with the team](#sharing-an-account). The host keeps the record in `team.db` inside the Factory's private agent directory ([teamCredentials.ts](../packages/cli/src/teamCredentials.ts)).

| Account | Who adds it | Who it runs for | Storage |
| --- | --- | --- | --- |
| Owner's Claude setup token (`claude setup-token`, then `loxomi accounts enroll <name>`) | The owner, on the host | The owner's own turns and the agents working for the owner, and teammates' work while the owner shares it | Encrypted in the owner's account store, as before |
| Owner's Codex login (`~/.codex`, or `loxomi accounts`) | The owner, on the host | The same | Codex's own login |
| Member Codex subscription ("Sign in with ChatGPT") | Its holder, through the official device flow | Turns that holder started, and other people's work while the holder shares it | Codex's own login in a private 0700 `CODEX_HOME` per subscription |
| Member Claude subscription ("Sign in with Claude") | Its holder, in their own Settings | The same | Encrypted in a private store per member, on the owner's Mac ([below](#a-members-own-claude)) |

### Sharing an account

Each account has a switch, **Share with the team**, in Settings › Accounts. It is off until the account's holder turns it on. While it is on, teammates' work can use the account's model, and uses up the account's limits.

- **Who can change it.** Only the holder, for their own accounts. The owner can't share a teammate's account, an admin can't, and a teammate can't share the owner's. Agents have no tool for it.
- **Which account runs a turn.** A person's own accounts always come first. Accounts shared with the team come after them. With no switch on, a turn runs only on the account of the person it runs for. The owner's own chats never use a shared account ([why](#which-account-a-chats-text-goes-to)).
- **What a teammate gets.** Use of the model, and nothing else. Their turn starts in a CLI home of its own, one per account and person. It has none of the holder's settings, instructions, skills, MCP servers, memories, files or history, and the CLI's own tools are off. What is attached to the account at the provider, such as claude.ai connectors and Codex apps and plugins, is off too. The turn never shows the token or the account's email ([sharing.ts](../packages/cli/src/sharing.ts)).
- **Whose rights the turn has.** Those of the person who started it, as on their own account ([below](#what-a-members-turn-can-reach)). Approvals and the owner's integrations don't come with the account.
- **When a change counts.** From the next turn, for the switch, for removing the account and for removing its holder or the teammate. A turn that is already running may finish. Signing in to a different login under the same name turns sharing off.
- **Capacity.** Other people's work runs on shared accounts only on capacity `team`. The switch does nothing on `personal` and `pooled`.
- **Who used it.** The account's Details list each turn someone else ran on it: the person, the agent and the time, for 90 days. Only the holder can read the list. In the chat's record, `ext.engine.started` names the account that ran the turn, its `holder` and `lent: true`.

Some accounts can't be shared. The switch says why:

| Account | Why |
| --- | --- |
| Claude account whose organization manages Claude Code settings | Claude Code reads those settings at every start and applies them, whatever LM asks for. The host checks this when the switch is turned on and again before each shared turn |
| Codex account on a business, enterprise or edu plan | Codex does the same with the organization's Codex settings |
| Codex login kept in the Keychain | The shared turn uses the holder's login file, so a renewed login reaches the holder. There is none in this case |

[sharingIsolation.test.ts](../packages/cli/test/sharingIsolation.test.ts) runs the real Claude Code and Codex on an account that has a connector, against fake providers, and checks what reaches the turn.

API keys are not used. `POST …/credentials` returns 409 `subscriptions_only` and reads nothing from the body. Key rows stored before this change remain listed with `usable: false` and `reason: "api_keys_not_used"`. They are never selected or decrypted, and the contributor or an Admin can still withdraw them, which destroys the stored key.

## Roles

`owner` is the host user and cannot be removed. `admin` manages members and any member subscription. `user` connects, disables and disconnects their own. Only the owner changes the capacity setting. Authority always comes from the request's bearer.

Members get a one-time enrollment token from `PUT /factories/:id/members/:member`. `POST /auth` exchanges it for a member bearer, and the token stops working. The host keeps only the SHA-256 of each member bearer, in `team.db`, so a sign-in survives a host restart. It ends when the member is removed or after 30 days unused. A new sign-in needs `PUT … {"role", "reissue": true}` from an Admin or the owner, which also invalidates any unused earlier token.

Removing a member:
- revokes their enrollment
- disables their subscriptions
- ends every bearer and live event socket the host issued to them
- fails their queued jobs
- deletes the Claude logins they connected
- turns off sharing on their accounts
- ends their [chat with the Orchestrator](#an-orchestrator-chat-for-each-person)

Re-adding the same ID mints a new code. Old bearers, old codes and old queued work stay dead, and only a fresh sign-in works. Their Codex subscriptions stay disabled until the holder turns them back on. A Claude account needs a new sign-in. A turn already running when the member is removed finishes, but the engine re-checks membership before each further attempt.

A member ID is either a username or a lowercase Workspace email:
- Username: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, case kept.
- Email: `^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`, at most 254 characters.

The principal is `{kind: "user", id}` with key `user:<id>`. The host never lowercases IDs or strips tags, so `a+ops@x` and `a@x` are different members, and an email with uppercase letters is rejected. Clients may send one `user:` prefix. In the path the ID is `encodeURIComponent(id)`, and the host decodes it exactly once. For example, `alice+ops@corp.example.com` becomes `alice%2Bops%40corp.example.com`, and a malformed escape returns 400.

## Teammates in agent chats

An active member gets the project's workspace: the agents, their chats live, the Queue and their own Settings. Membership is the grant. There is no invitation per chat. The owner's plain sessions and [the owner's chat with the Orchestrator](#an-orchestrator-chat-for-each-person) stay private, also for an admin. The owner's "Invite a teammate" button in a chat opens Settings › Teammates.

A member joins with their one-time code: in LM.app on their own Mac ([below](#joining-from-lmapp)), on the hosted page after Google sign-in, or in the local web console. They enter it once. After that, the iPhone app opens the project with the same Google account. It has no place to enter a code.

| In an agent chat | Owner | Member (`admin` or `user`) |
| --- | --- | --- |
| Read the chat live, with each author's name | Yes | Yes, without [what is put to someone else](#asks-and-approvals-in-a-chat) |
| Post text | Yes | Yes, under their own name |
| Read the agents' [message board](factory.md#message-board) | Yes | Yes |
| Attach files or images, stop, steer, branch, choose the model or effort | Yes | 403 |
| Approve a protected action | Yes | 403. The chat says that a call waits and for which tool, but not what it would do. A call to the member's own MCP server is theirs to approve |
| Answer a job's [question or step](factory-task-queue.md#asks-to-a-person) | What is put to the owner: every step, and what only the owner decides | Questions about their own jobs. 403 for the rest, which isn't shown. The job still runs on their account after the owner answers |
| Answer an agent's question | Yes | Only in their own turn, or when it is asked of them |
| Host settings, machines, remote access, host stats, agent settings and monitors | Yes | 403 |
| Invite and remove members | Yes | `admin` only |

An agent's chat is shared. Whatever the owner writes there and whatever an agent prints there, including output from the owner's tools on the owner's turn, is visible to every member and is part of the chat's later context. While the project has teammates, the owner reads "Teammates can read this chat." under the message field of each such chat, on the page and on the iPhone.

### Asks and approvals in a chat

An ask or an approval appears in the chat of the agent that waits for it, and everyone reads that chat. What it says is for the person it is put to. The host leaves it out of each event as it sends the event to someone else, live and on replay. It decides from its own records of asks and tasks, not from the event, so this also covers chats from before the rule.

| In the chat | The person it is put to, and the owner | Everybody else |
| --- | --- | --- |
| An agent files or withdraws an ask | All of it | That it did, and for which task |
| An agent reads a task | The task with its history | The task without asks to others and without the owner's messages, as on the Queue |
| An agent reads its inbox, pending approvals, approval history or the owner's past sessions | All of it | That it did |
| A call waits for approval, or was put to someone before | The call, its input and its reason | That it was made, that it waits, for which tool, and on whom |
| A summary of the chat for a new session | All of it, though no app shows it | That there was one |

The owner also reads a question that is put to a member, but only the member can answer it.

Until LM knows whether a call needs someone's decision, only the owner sees the call. That takes moments, or as long as an automatic review does. A call that needs none reaches everybody as it starts.

Two things the host can't take out:

- **An agent's own words.** An agent that filed an ask or read one can repeat it in an answer. The same goes for the short line that Claude Code writes for each of its own steps. The host can't check either.
- **What someone writes for everyone.** Tasks, notes, results and the message board are for the whole project, also when the owner's Orchestrator writes them. So is a question that an agent asks in the chat itself (`ask_user`).

In the code: [forReader.ts](../packages/cli/src/forReader.ts) has the rule. `tellEvent` in [server.ts](../packages/server/src/server.ts) applies it, and `callDecided` there says when a call goes out. An event that can't be checked is not sent. The tests are in [ownersChat.host.test.ts](../packages/cli/test/ownersChat.host.test.ts).

### Joining from LM.app

A teammate installs LM.app on their own Mac, chooses **Join a Team…**, pastes the code and signs in with Google in their browser. **Just join** then opens the project in LM.app like any other. **Bring your agents** looks at their past work first ([below](#bringing-agents-along)). The factory stays the owner's: agents, Queue, files and chats are on the owner's Mac, and LM.app starts no host, agents or Queue for the project on the teammate's Mac. The first screen, the project list and the File menu have **Join a Team…**.

**What the owner needs.** Remote access turned on, with a [Google client for LM.app](REMOTE-HOSTING.md#joining-from-lmapp), and the teammate's Google address. **Settings › Teammates › Add teammate** then shows one message to send: where to download LM, what to do, and the code. Without one of these, the dialog says first what is missing and what to do, and that **New sign-in code** then gives the message. The host's plain code (`sau_…`) is still there for what it can do: without the Google client it lets the teammate in on the hosted page, and otherwise it works only on the owner's Mac, behind **Show a code for this Mac**. LM.app on another Mac refuses a plain code and names what the owner has to turn on.

**The code** starts with `lm1_`. It holds the address of the team's page, the project, the one-time code and the address of the person it is for. LM.app shows the address and the person before it opens Google, and a sign-in with another Google account doesn't use the code up. The hosted page takes the same text.

**In LM.app**

| What | How |
| --- | --- |
| The project | A row in the project list, marked "Team project on Sam's Mac". In the window, the same line stands under the project's name |
| Own accounts and MCP servers | In the project's Settings. They are kept on the owner's Mac, as on the hosted page |
| Staying joined | After a restart of the app or the Mac. The Google sign-in is in the teammate's macOS Keychain (`dev.loxomi.team-signin`), and LM.app renews it about once an hour. If Google ends it, the project asks for Google again, without a new code |
| No network, or the owner's Mac is off | The project says which of the two it is, and goes on by itself |
| Removed by the owner | The project closes in the window at once and says why. The row in the list stays, with **Details**, until the teammate removes it or joins again |
| Leaving | **Leave…** in the project list, or the button beside the name in the project. It takes the person off the owner's list. If the owner's Mac is off, LM.app offers to take the project off this Mac only, and the owner still sees them until they remove them |
| A second Mac | The same code works there again for the same person, as long as they are a member |
| Their own projects | Run on their own Mac as before. The team can't see them |

**A folder with the team's project.** When the teammate opens a folder that has a Git remote in common with the team's project, LM.app opens the team's project and starts no host in the folder. Folders are compared by their remotes (`github.com/acme/atlas`), without logins. `lm agents start` in a terminal doesn't check this.

**What goes where.** The page in the window talks only to LM.app's own server on 127.0.0.1. That server sends each request to the team's relay with the teammate's Google ID token, as the hosted page does, so the relay, the connector and the host check a member of LM.app exactly as they check one on the hosted page. The page never gets a token. One file for each team is in `~/Library/Application Support/LM/teams`, readable by the user only and without a token in it.

**Versions.** The owner's side names the oldest LM.app it works with (`TEAM_APP` in [connector.ts](../packages/remote/src/connector.ts)). An older LM.app asks the teammate to update it, and does nothing in the project until then.

In the code: [lib/team](../apps/factory-ui/lib/team) (codes, Google, Keychain, relay calls), [app/join](../apps/factory-ui/app/join) and [team.tsx](../apps/factory-ui/app/team.tsx) (screens), [teams.ts](../apps/desktop/src/teams.ts) (the app). The tests are `team-code`, `team-join` and `team-dom` in [apps/factory-ui/tests](../apps/factory-ui/tests), and [team-e2e.ts](../apps/desktop/test/team-e2e.ts) runs a built LM.app against a second HOME, with stand-ins for Google and the Keychain.

### An Orchestrator chat for each person

The owner and every member have a chat of their own with the Orchestrator. It is one Orchestrator in all of them: the same role, rules, agents, Queue and codebase. Only the chat is separate. LM makes a member's chat when they join, and at the next start of the host for anyone who joined before.

| | The owner's chat | A member's chat |
| --- | --- | --- |
| Name | Orchestrator | Orchestrator · Kabir Singh |
| Agent id | `orchestrator` | `orchestrator-kabir-singh` |
| Opens first for | The owner | That member |
| Who reads it | The owner alone | Everyone in the project, the owner included |

- **Names.** The name comes from the member's id, without the email address. Two members with the same name become "Sam" and "Sam 2".
- **The owner's chat is closed.** Nobody else opens it, not even an admin: not live, not its history, not through the relay. They get 403 `owner_chat` with a sentence that says so, which apps from before the rule show too. It is in none of their lists. Who was in it before doesn't matter, and there is no link to invite someone into it. On the Queue its Orchestrator is only a name. A team whose lead does the work itself instead of ordering it has no Orchestrator chats, and its lead's chat is an agent's chat.
- **It stays the owner's.** LM marks the chat as the owner's in its ledger. The mark stays when the team's files later name another lead or give this agent a role that does the work itself, and after a reset of the agents. Members then can't give that agent work, because it would run in that chat. At its first start, an LM with the mark also marks earlier chats: those of any agent that leads now, that had members' Orchestrators beside it, or that is called `orchestrator`. In doubt a chat counts as the owner's.
- **Nothing that a member started runs in the owner's chat.** What would wake the owner's Orchestrator in or after a member's turn goes to that member's own one: orders, messages, results, blocked jobs, problems an agent found, calls that wait for the owner, asks to the owner, a mention on the message board and LM's own questions. LM makes the member's chat first if there is none. Whoever started the turn counts, and not whose job it is about. Work whose starter LM can't tell waits until the owner adopts it. For someone who left the project nothing runs. The news then stays in the inbox of the owner's Orchestrator.
- **A member's chat is as open as an agent's chat.** Everyone in the project can read it and write in it. The owner writes there on the owner's account.
- **Asking an agent for the owner's chat.** No tool of another agent reaches it: `recall_session` reads only the agent's own chat, memory is each person's own, and work for a member can't read `~/.loxomi` ([what is closed](#where-a-members-work-happens)). The owner's Orchestrator is told not to repeat it. That is an instruction, and the host can't check an agent's words.
- **Results.** Results, blockers and the host's notes about work that stands still go to the chat that ordered the job. An agent's message about a job is refused in any other Orchestrator chat, and the refusal names the right one.
- **Who asked.** A task's card and ticket show "Asked by" with the name of whoever asked, when that is someone other than the reader. Work that an agent started by itself has no such line.
- **Questions.** A question about a member's job goes to that member, in this chat and on the Queue ([how](factory-task-queue.md#asks-to-a-person)).
- **What belongs to the owner.** Approvals, problems found by watching agents on the owner's schedule, proposals, and holding a task for the owner stay with the owner and the owner's Orchestrator. An ask or an approval on a member's job reaches the owner as a card that LM files itself, without a turn. The member's Orchestrator only hears that something waits for the owner, and not what. A member's Orchestrator has no tool to approve and none to edit agents' instructions. Nothing said in its chat counts as the owner's approval.
- **Between the chats.** The Orchestrators message each other as peers with `factory_send`. In a member's turn the owner's can't be reached, and the refusal points to `factory_ask_owner`. If they disagree, the owner's decides.
- **Settings.** The model, skills and instructions are those of the owner's Orchestrator. Change them there.

When a member is removed, their chat ends. The owner still sees it in the sidebar as "Ended" and can read it, and nobody can write in it (409 `chat_ended`). Tasks that were open there move to the owner's Orchestrator, which gets one note that lists them. A member who comes back gets a new chat with a new id.

In the code: `orchestratorOf(person)`, `personOf(agent)` and `orchestrators()` in [runtime.ts](../packages/core/src/factory/runtime.ts), and the names in [people.ts](../packages/core/src/factory/people.ts). In `GET /agents`, `you: true` marks the caller's own chat, and `ended: true` a chat that ended (the owner only). `orderedFrom` in [roles.ts](../packages/cli/src/roles.ts) says where something goes that a member started, and `deliverJob` asks it once more before every turn. The mark is `keepForOwner` and `isOwners` in [ledger.ts](../packages/core/src/ledger.ts). The tests are in [orchestratorChats.host.test.ts](../packages/cli/test/orchestratorChats.host.test.ts), and every way into the owner's chat is in [ownersChatTurns.host.test.ts](../packages/cli/test/ownersChatTurns.host.test.ts).

### Who works on what

Every agent knows the people in the project and what each has open, so work of different people stays in step without anyone asking.

- **At the start of a turn.** The turn's input opens with a block of at most ten lines from the host, before the message or job itself: each person's name, role, whether they are here or when they last were, the id of their Orchestrator chat, and how much they have open and finished in the last day. The open jobs follow, other people's first, with the agent and the state. With more than fits, it says how many are left out. It is written at the start of every turn, so it is current then.
- **On demand.** `factory_directory` returns `now` and `people` with everything: up to 60 open jobs and 40 finished ones for each person, and what each job waits for. "What is Kabir working on?" is answered from there, and nobody is woken.
- **One person.** With nobody but the owner in the project there is no block, no rule about people, and `factory_directory` is as it was.
- **Work that touches.** The rule is in every agent's instructions while there is more than one person (`TEAM_RULE`). The Orchestrator compares with the open jobs before it orders one, and a worker before its first edit. The two agents settle on the other task who goes first or how to split. Until then the job that started first goes first. A person hears of it from their own Orchestrator, and only if it changes their result or when they get it. No file is locked.
- **Whose work it is.** A job belongs to the person who started it, also when agents split or hand it on. A job that names nobody, and the work of someone who left, count as the owner's.
- **Here or not.** Someone is here while a chat of theirs is open or their page asked the host for something in the last two minutes. The last time is kept in `person_seen` in `team.db`, and goes when the member is removed.

**What others never get.** The owner's chat with the Orchestrator, email addresses, accounts, usage, logins, the owner's approvals, questions put to someone else, plain sessions and personal memory are in neither of the two. Where an id is an address, everybody else reads the name made from it. The host takes other people's addresses out of every answer and live event it sends a member (`redactFor`). An admin still sees them in Settings, where they manage the members. Live events don't tell a member which account ran a turn or how much of it is used (`eventFor`).

In the code: [teamWork.ts](../packages/core/src/factory/teamWork.ts) writes the block, the view and the rule, `projectWork(now?)` in [runtime.ts](../packages/core/src/factory/runtime.ts) reads them from the Queue, and `people()` and `hooks()` in [teamCredentials.ts](../packages/cli/src/teamCredentials.ts) say who is there. The tests are in [teamWork.host.test.ts](../packages/cli/test/teamWork.host.test.ts), and [teamWork.wire.test.ts](../packages/cli/test/teamWork.wire.test.ts) reads the block as Claude Code and Codex get it.

### Whose account runs the turn

A member's message runs on that member's own account, or on one that [is shared with the team](#sharing-an-account). The message is always posted. When it can't run, the send answers `{posted: true, turn: false, code, message}`, no turn starts, and the chat shows the reason:
- `no_account`: they have no connected subscription that is on, and nobody shares one.
- `capacity_not_team`: the owner has not set capacity to `team`.

Members connect their own Codex and Claude accounts. When an agent is set to a model of an engine the member has no account for, and nobody shares one, their turn runs on Auto and the agent's setting stays as it was. When the person a chat's turns run for changes, the next turn starts a new native session with a summary of the chat, as any change of account does.

#### Which account a chat's text goes to

The provider of the account that runs a turn receives the chat's text: the new message, what the CLI's session holds, and a summary of the chat when a new session starts. So whoever may start a turn in a chat also decides whose account its text goes to.

| Chat | Its text goes to |
| --- | --- |
| The owner's chat with the Orchestrator, and the owner's plain chats | The owner's own accounts only: those on the host and those the owner connected for this Factory |
| A member's chat with the Orchestrator, and every other agent's chat | The account of whoever starts a turn there, or one shared with the team when theirs has no room |

- **A lock of its own.** The engine leaves out every other account before it builds anything from the owner's chat, a summary included (`ownersAlone` in [auto.ts](../packages/core/src/engines/auto.ts)). It doesn't rely on the rule above for who may start a turn there. A turn there for anyone but the owner fails with `initiator_refused`.
- **When none of the owner's accounts has room,** the turn fails with the usual sentence about the used-up plan. It doesn't move to an account that a member shares, and says so.
- **What went out before stays out.** Before this rule, a message or a waiting approval from a member's job could start a turn in the owner's chat on the member's account, with a summary of the chat. LM can't take back what a provider received then. The chat's record shows it: `ext.engine.started` names the account and its `holder`.

On a member's Codex login, and on a shared one, Codex can start only its own helper on the owner's Mac ([memberCodex.ts](../packages/cli/src/memberCodex.ts)). The helper runs the model's tool calls, LM's tools included. The hooks, notify command and local MCP servers that a business, enterprise or edu workspace sets in Codex don't run there. This block, and the one for [Claude Code](#a-members-own-claude), uses the macOS sandbox. On a Linux host there is no such block, and those programs run there.

### A member's own Claude

A member chooses **Sign in with Claude** in Settings › Accounts, in LM.app, on the hosted page or in the local web console. A short notice comes first: the login is stored encrypted on the owner's Mac, it is used for their own messages, and they can remove it at any time. The host refuses a member's start that doesn't carry `accept: true`, the confirmation of that notice (400 `notice_required`). They then finish on Claude's page and paste the code it shows. The sign-in is offered when the host is a Mac.

- **Who can sign in.** Only the member, for themselves. Each person's sign-ins are a separate store, so the owner, an admin or another member gets 404 for its id, and nobody can paste a token for someone else. Claude setup tokens stay the owner's, on the host.
- **What it runs.** Turns this member started, and agent work delegated from them. Other people's work runs on it only while the member [shares it](#sharing-an-account). The host checks the turn's initiator against the holder when it picks the account and again when it hands the token to Claude Code. With no verified initiator it hands out nothing.
- **Where it is kept.** The access and refresh tokens are sealed with AES-256-GCM in `claude-signins/m-<hash>/` inside the Factory's private directory, with the key in the OS secret store. They are never in `~/.loxomi/claude-signins`, so the owner's agents and SSH machines don't get them. The host refreshes them as it does the owner's, and hosts on one Mac share one lock per login ([memberSignins.ts](../packages/cli/src/claudeSignin/memberSignins.ts)).
- **What Claude Code sees.** The access token only, and a config directory of its own per account. It never reads the owner's `~/.claude`. If the account belongs to an organization that manages Claude Code settings, Claude Code applies them, but it can't start another program on the owner's Mac, so the organization's hooks don't run there.
- **What others see.** The account's name, holder, status and usage, as for a Codex subscription. The host never writes the account's email down, so no answer can show it.
- **Turning it off, signing in again, removing it.** The holder does these in the row's More menu. An admin or the owner can disconnect it, but can't sign in again for the holder. Removing the account or the member revokes it at once, then deletes the stored login, its key and its config directory. If the host stops in between, its next refresh pass deletes what is left. A turn that is already running keeps the access token it started with.

### What a member's turn can reach

These rules cover the member's own turn and every agent turn delegated from it, at any depth:
- **MCP servers.** The owner's own servers (the user config) are not listed and can't be called, also when the owner speaks on a member's task. Servers the project commits in `.secondaxis/mcp.json` stay available. A project server with the same name as one of the owner's counts as the project's. The member's own servers are added (next section).
- **The owner's tools.** Web search on the owner's key, approvals, effort, agent creation and instructions, monitors, skills and contracts are withheld, also when the owner speaks on a member's task ([teamChat.ts](../packages/cli/src/teamChat.ts)).
- **Protected actions** still ask the owner.
- **Files and commands.** Their work happens in the project itself (next section).
- **Skills and instructions.** The project's own skills and instruction files load. The owner's personal ones, `~/.loxomi/skills`, `~/.secondaxis/AGENTS.md`, files above the project's repository, `~/.claude`, `~/.codex` and `~/.agents`, don't, and neither do the owner's hooks, plugins, memories, notify command, MCP servers and connected apps.
- **Files that a text names.** Claude Code reads a file whose name stands in a person's message as `@path`. On a member's turn it doesn't: the agent opens what it needs with LM's tools, inside the project. What the person of a turn didn't write, such as an agent's message, task text, a board post, a summary or an answer that an agent worded, never loads a file, on the owner's turns too.
- **Memory.** Searches and saves use the member's own memory. When the owner speaks on a member's task, the agent has no memory to search or to save in, because it would be the owner's. The owner's pinned preferences are in no prompt of such work.
- **Queue.** Agents read the whole Queue, as everyone in the project does, and change only work the member started. They can write a message on any task.

### Where a member's work happens

A member's agents work in the project itself, on the owner's Mac, as the owner's agents do: the same agents and Queue, ordinary linked worktrees, the same project skills and instructions.

**Invite only people you trust with this.** A member's job can reach the whole codebase, with the files that Git ignores, such as `.env`. Code that it changes runs on the owner's Mac as soon as someone runs it, and so does what it leaves in a folder of the project where someone later uses Git. It can also read keys that other programs on this Mac hold in their environment: macOS shows them to every program of the same user, and no sandbox rule stops that. Closing this gap needs a separate macOS user or a virtual machine.

**Whose work it is.** The rule follows who started the work, not who sent the last message: delegation, Queue tasks, retries, restarts and board mentions. The host stores the starter with each task, event and job. When the owner speaks on a member's task, the turn runs on the owner's account and stays the member's work, and so does what the agent delegates from it. Work whose starter the host can't name gets the same rule. The owner's own work is as before.

**What is open.** All files of the project and its linked worktrees, to read and to write, committed or not. Installed packages, and a temporary home folder for each command, where package managers put their caches. The internet, as for the owner's agents. The names of the folders above the project can be listed.

**What stays closed.**

- The owner's home folder outside the project: other projects, `~/.ssh`, `~/.claude`, `~/.codex`, `~/.agents`, `~/.loxomi`, the Keychain's files.
- LM's own files and its port on this Mac, so the host's token and the owner's key.
- Writing to what steers the owner's programs: the project's Git settings and hooks, and `.claude`, `.codex`, `.secondaxis` and `.loxomi` in the main checkout. In a linked worktree under `.worktrees/` a job may change those four folders and commit them. They count for the owner from the merge on. Git's settings can't be read either while they hold a login, such as a remote with a password in its address.
- Claude Code's and Codex's own tools. They run outside LM's sandbox, so the agent uses LM's tools instead, on either engine.

**Git.** Commits, branches, worktrees, fetches and pushes of a work branch or of `dev` run without a question. These wait for the owner, whose yes covers that one push:

- a push to `main`, `master` or the remote's default branch
- a forced push
- deleting a branch on the remote
- a tag, or a push of everything at once (`--all`, `--mirror`)

A fetch or push signs in with the owner's SSH agent only as a command of its own, to a remote that the project has set up. `cd`, `echo`, a few reading Git commands and `| tail` may stand beside it. A push inside another command is refused, and the agent is told why. LM can't see a push that a script hides. Such a push gets no sign-in, so it reaches only a server that asks for none. A push with the owner's sign-in doesn't run the project's pre-push hook, because a hook could use the sign-in too. If the owner turned off Git without asking, every push of a member's job asks.

**Without a sandbox.** On a computer without the macOS sandbox, each change, and each command that does more than read, asks the owner.

The code is in [policyImport.ts](../packages/cli/src/policyImport.ts) (`SharedWorkspace`), [factoryGit.ts](../packages/cli/src/factoryGit.ts) (`sharedGit`) and [sandbox.ts](../packages/core/src/agent/sandbox.ts) (`sharedProtections`).

### A member's own MCP servers

A member adds a remote MCP server in Settings › MCP servers: a name, an `https` address and, if the server needs one, a token with the header it goes in (`Authorization: Bearer` by default). The host connects before it keeps the server, over streamable HTTP or the older HTTP+SSE.

- **Who sees it.** Only that member sees the list in Settings, and only they can remove a server. The owner and admins get 403 or their own list. A call an agent makes in a chat shows there like any other.
- **When it is mounted.** On turns that member started and agent work delegated from them, opened when the turn starts and closed when it ends. Its tools are named `mcp__<server>__<tool>`. On the member's turn their own server wins over a server of the project with the same name. A coordinator, whose turns for a member only coordinate, can still use them on the member's own message.
- **Who approves.** On the member's own message a call runs unasked, unless the project's policy says `ask`. Agent work delegated from their turn asks. Both go to the member, in the chat of the agent that waits, and nobody else decides them. A job that waits for one is under "Needs you" on that member's Queue, with the call and the buttons. For everyone else it says "Waiting for" and their name ([factory-task-queue.md](factory-task-queue.md#a-jobs-tool-call-that-waits-for-approval)).
- **What it returns** is part of the chat, so every member can read it.
- **Failure.** A server that doesn't answer in 10 seconds costs only its own tools on that turn. Its row says why, and it is tried again after a minute.

The address and the token are sealed with AES-256-GCM in `team.db`. The key is in the OS secret store, one per server, and the ciphertext is bound to the Factory, the member and the server. If the secret store can't be used, the server isn't added. No answer, log or error holds the full address or the token, and both are cut from what the server returns. Removing the server or the member deletes the row and the key and closes open connections at once. Adding the member again brings nothing back.

The host makes these requests for someone who is not its owner. It calls only `https` servers on public addresses, checks the address before every request, follows no redirect, and sends `${VAR}` as written instead of reading the host's environment ([memberMcps.ts](../packages/cli/src/memberMcps.ts)).

| Route | Answer |
| --- | --- |
| `GET /factories/:id/mcp` | `{servers: [{id, name, host, hasToken, tools, problem?, createdAt}]}`, the caller's own |
| `POST /factories/:id/mcp` `{name, url, token?, header?}` | 201 `{server}`. 422 `unreachable`, 400 `invalid` or `not_public`, 409 `conflict` or `limit` (10), 503 `locked` |
| `DELETE /factories/:id/mcp/:server` | `{server}` |

The owner gets 403 on all three: the owner's servers are in the user config.

### Bringing agents along

A teammate can bring their own agents to the team. A setup agent on their computer looks at their past Claude Code and Codex sessions in the project, and at the agents and skills they already have, and proposes agents. They choose, change and send them. The team's setup agent merges what arrives, and the owner allows it once.

It is optional and changes nothing about joining. A teammate starts it in LM.app when they join, or later under Settings › Teammates. It needs LM.app on the teammate's own Mac, a checkout of the project there, and Claude Code or Codex. The study runs on the person's own account: the sign-in that Claude Code or Codex has in Terminal, or a Claude account that they connected in LM on that Mac. Without any, **Sign in with Claude** is on the first screen. Codex is signed in with `codex login` in Terminal. There is no browser or phone version, because the sessions are only on that computer.

| Step | What the teammate sees |
| --- | --- |
| Start | The project's folder, which LM finds by its Git remote. Which of their accounts does the study. A field for what it should focus on |
| Study | What the setup agent is doing. They can stop it, leave the page or quit LM. The study goes on, and its state is kept |
| Result | A card for each agent: what it does, when it gets a job and what it is based on. Agents they already have are marked. They select, read and change the full text, or tell the setup agent what to change. With nothing worth an agent, it says so and proposes none |
| Send | The full text of what leaves the computer. **Bring these agents to the factory** sends the selected agents and nothing else |
| After that | What became of each: being merged, waiting for the owner, in the team, merged into another agent, or left out with the reason. Until the owner decides, they can take all of it back |

**What stays on the teammate's computer.** The sessions, the digests made from them, the notes to the setup agent, and what each proposal is based on. Everything is in `~/.loxomi/bring/`, readable only by them. Their own Claude or Codex account reads the digests, as it did when the sessions ran. The setup agent there can only read, in a folder made for the study. It runs without their hooks and MCP servers, except that Codex also loads the person's own `~/.codex/AGENTS.md`.

**Claude accounts in LM.** Each one is a choice by its name. LM renews its login and hands it to Claude Code through an open file without a name, as it does for its own turns. The login is in no argument, log or file of the study, and it is never sent. A sign-in from the first screen is kept on this Mac in `~/.loxomi/claude-signins`, sealed with a key in the Keychain. It is not the sign-in that a teammate can add for their messages in the project, which is kept on the owner's Mac. An account that somebody shares with the person is never offered.

**What is taken out before it is shown.** Credentials, email addresses, private folders outside the project and sentences quoted from a session. In instructions, "[sentence taken out]" shows where one was. A file that the person already has comes without its settings, such as permissions, hooks, models and MCP servers. The card says what stayed behind. The host checks for credentials again and refuses what still has one.

**What can't come along.** Permissions, approvals, hooks, accounts, MCP servers, models and logins. The format has no place for them, and the host refuses an unknown field by its name.

**The merge.** The host keeps what arrives as data. It becomes a task for the team's setup agent, or for the Orchestrator if the team has no setup agent. That agent compares each brought agent with those that are here: it adds it, improves the one that already does this, or leaves it out. It may rewrite a text, and says so if the meaning changed.

**The owner's yes.** One card names who brings what, what each new agent does, what changes in an existing one, what runs on a schedule and which scripts come along. The task shows every text that takes effect, word for word, with the old and new lines of a changed agent. After the yes, LM puts it into effect in one step on the running host. A no deletes what was sent. In their own words, the owner can also ask for another merge.

A brought agent is then an agent of the team like any other. Everyone sees it, it gets jobs in its area from anyone, and it stays when the teammate leaves. Sending again before the owner decided adds to the same card. Sending an agent again later updates it, with one yes again. A person can send ten times an hour.

| Route, for a signed-in teammate | Answer |
| --- | --- |
| `GET /factories/:id/contributions` | `{version, contributions}`, the caller's own, with the state of each agent |
| `POST /factories/:id/contributions` `{contribution: {version: 1, agents}}` | 202 `{contribution}`. 400 `invalid` says in plain words what is wrong |
| `DELETE /factories/:id/contributions/:number` | `{contribution}`. 409 `conflict` once the owner has decided |

The owner gets 400 `owner`, because their own setup agent already reads their sessions here. Through the relay it is the operation `bring-agents` with the actions `state`, `send` and `withdraw`. A host, connector or relay from before this feature answers that it can't take agents yet, and nothing is lost.

In the code: the study is in [packages/cli/src/bring/](../packages/cli/src/bring/study.ts), run as `lm bring`, the format in [contribution.ts](../packages/core/src/factory/contribution.ts), the merge and the yes in [contributions.ts](../packages/core/src/factory/contributions.ts), and the screens in [apps/factory-ui/app/bring/](../apps/factory-ui/app/bring/bring-agents.tsx). [bring.combined.test.ts](../packages/cli/test/bring.combined.test.ts) runs both computers with a relay and a connector on invented sessions. `bun packages/cli/test/bring-study-run.ts claude` (or `codex`) runs the study with the real program on invented sessions, on your own plan. `bun packages/cli/test/bring-engines-run.ts claude --signin` starts the installed Claude Code on an invented account in LM, with a model made up on this Mac.

### Presence and names

`GET /session/:id` returns `you` (the caller's principal key), `present` (who has the chat open: `{principal, name, role}`) and, for a member, `turns` (`{ok: true}` or `{ok: false, code, message}`). The event socket sends `{type: "presence", present, change: {kind, principal, name}}` when someone's first tab opens or last tab closes, with `kind` `presence.joined` or `presence.left`. Live presence is not stored. The ledger records a member's first visit to a chat, and `presence.left` when they are removed.

`GET /agents` gives a member `name`, `agentId`, `description`, `paused`, `running` and `activity`, `you` on [their own Orchestrator](#an-orchestrator-chat-for-each-person), and `waitingApproval` when calls to their own MCP servers wait for them. It has nothing about models, permissions, the owner's approvals or job titles. Everyone's jobs are on the Queue. The owner's Orchestrator isn't in it. In the owner's own answer, `shared: true` marks each chat that teammates can read.

### Restarts and removal

| Kept by | What | Ends |
| --- | --- | --- |
| Host, `team.db` | SHA-256 of the member's bearer | Removal, or 30 days unused |
| Connector, `members.json` (0600) | The hosted pairing: the bearer sealed with AES-256-GCM, bound to the workspace, the member and the Google account. The key is in the OS secret store | Removal, or a different Google account with that email |
| Local web console, `~/.loxomi/web-sessions` (0600) | The browser session, encrypted with a key derived from the browser's own cookie. The page keeps a second half, of which the file has only the hash. The cookie alone, which every port of 127.0.0.1 receives, gets 401 | Sign-out, removal, or 12 hours |

Removing a member closes their open chats at once, ends all three and deletes their MCP servers and Claude logins. Adding them again needs a new code. If the secret store can't be used, a pairing lasts until the connector restarts.

### Not included

- **MCP servers on a member's own computer** (stdio). The host can't reach them.
- **MCP servers that only offer a browser sign-in** (OAuth). A member needs a token to add one.

The rules are tested together on a throwaway host, relay and connector in [teammates.combined.test.ts](../packages/cli/test/teammates.combined.test.ts), and work in the shared project in the real sandbox in [sharedProject.test.ts](../packages/cli/test/sharedProject.test.ts). [teammate-real-run.ts](../packages/cli/test/teammate-real-run.ts) checks the same with the installed Claude Code and Codex against a fake model.

## Capacity

| Setting | Work the owner started | Work a member started |
| --- | --- | --- |
| `personal` (default) | Owner's own accounts | Refused |
| `team` | Owner's own accounts, then accounts teammates share, except in [the owner's own chats](#which-account-a-chats-text-goes-to) | The member's own subscriptions, then accounts shared with the team |
| `pooled` | Owner's own accounts | Refused |

The owner's own accounts are the accounts on the host and the Codex accounts the owner connected in Settings for this Factory.

"Work" includes every agent turn delegated from it, at any depth (see below). The pool is read on every selection, and each account is checked again immediately before a child process starts. Disabling, disconnecting or removing a member therefore applies to the next attempt. An unusable account reports `auth`, and with no remaining capacity the turn fails. Work a member started runs on an account of the owner's only while the owner shares it.

### Who pays for agent work

Each turn is billed to its **initiator**: the verified person whose request started the chain.
- A person's own turn: that person. A turn cannot name someone else.
- An agent turn: the initiator the host recorded on the job when it was created. Jobs and tasks created during a turn inherit that turn's initiator. Report, approval and monitor wakes inherit the initiator of the work that caused them. The initiator survives queueing, retries, reassignment and restart. It never comes from tool input, a message body or HTTP JSON.

Selection runs for the initiator, not for the agent. The engine passes it to `Pool.accounts(author, initiator)` and to each launch as `Attempt.initiator`, so a member subscription is checked against its holder again at launch. If the host cannot verify the initiator, its membership, capacity `team` or an available subscription, the turn ends with `turn.completed` `stopReason: "error"` and one of these messages. It is not run on any other account:
- `This agent work has no verified initiator, so it was not run. …`
- `<id> is not an active member of this Factory, so work they started was not run.`
- `Member capacity is off in this Factory, so work <id> started was not run on any account.`

When none of the initiator's accounts can run the turn, the event has `code: "no_account"` and says in plain words which plan is used up, until when, or that an account has to be connected (`packages/core/src/engines/noAccount.ts`). Only the initiator receives that text and `noAccount` (`whose`, `connect`, `until`, `times`, `why`, `todo`, `waits`). Everyone else, the owner too, receives `This didn't run. Only <name> can see why.` In an agent's chat the work [waits and goes on by itself](factory-task-queue.md#work-that-waits-for-an-account): then `noAccount.waits` is `true`, also for everyone else, who reads `This waits and goes on by itself. Only <name> can see why.` A time comes from the provider and only from the window that is full. If nobody said when that one resets, the text says so.

An agent message steers into a running turn only when both have the same initiator, and the owner can steer an agent turn only when the owner is its initiator. Otherwise the message waits for its own turn.

## Accounts in Settings

`GET /factories/:id/team` returns `accounts: AccountView[]` and `canAdd`. The host's own accounts are re-discovered at most once a minute, and only after the membership check passes. Their usage and check status are current on every request. Opening Accounts (this GET) also starts the usage checks that are due for the viewer's own accounts (see below).

| Field | Meaning |
| --- | --- |
| `id` | `acc_<16 hex>` for a host account (a hash of the Factory and host key, so no host name or path leaks), `env_<provider>_<n>` for an environment variable (`n` is the variable's fixed place in `ENV_VARIABLES`, so ids don't move when another variable goes), `ms_…` for a member subscription |
| `holder`, `mine` | Who the account belongs to; true when that is the viewer |
| `source` | `setup-token`, `codex-login`, `device-login`, `env`, `claude-code-login`, or `claude-signin` for a Sign in with Claude account. The owner gets `claude-signin` rows on every read, including a relayed one (the phone app and the hosted page). A relayed read leaves out the email (`account` is `null`) and never starts a usage read for them: their figures come from the record the host refreshes every 5 minutes. A member never gets the owner's. A member's own Claude account is an `ms_…` row with this source. Everyone in the Factory gets it, and it has no `account` |
| `env` | For `source: "env"`: `{where: "file", file, loaded}` when a dotenv file Bun loads from the host's directory defines it (`loaded: false` means it is only in the file), or `{where: "environment"}` when the shell or launcher exported it |
| `hint` | One supported next step, on rows agents do not use |
| `state`, `reason` | `connected` or `unavailable`, with a reason: `missing_secret`, `signed_out`, `probe_failed`, `not_checked`, `duplicate`, `disabled`, `removed`, `not_used_by_agents` |
| `pool` | `{eligible, reason?}`: whether it can serve its holder's jobs now. Reasons include `duplicate`, `unavailable`, `capacity_not_team` and `not_used_by_agents` |
| `windows`, `checkedAt` | The last good usage and when it was obtained, or `null` when none exists. A failed check never clears them. `[]` means a read succeeded and reported no window. `usedPercent` 0 and 100 are real values; a value the provider did not report is `null`, never 0. `limitReached: true` appears on a window only when the provider rejected work for that window; its `usedPercent` can still be `null` |
| `usage` | `reported` (windows hold data), `not_reported` (nothing yet, or the last read reported none) or `unsupported` (this credential type has no usage source on this host) |
| `lastCheck` | `{at, ok, code?}` for the most recent check, good or not. `code` is `signed_out`, `rate_limited`, `probe_failed`, `permission` or `unsupported`, never a provider message. Absent when the account was never checked or has nothing to check |
| `checking` | `true` while a check is in flight, including one an open started |
| `stale` | `true` when `checkedAt` is older than 10 minutes (`USAGE_TTL_MS`) |
| `canDelete`, `lastRunnable` | `canDelete: true` when this viewer may delete the account from this Mac (see [Deleting an account](#deleting-an-account)). It is absent on every other row and on every relayed request. `lastRunnable: true` comes only with `canDelete`: the holder's agents have no other account to run on |
| `shared` | `true` while its holder [shares it with the team](#sharing-an-account). Everyone who sees the row sees this |
| `canShare`, `shareRefusal` | For the holder only: whether they can share it, and if not, why: `keychain` or `organization`. `canShare` is absent on accounts agents don't use |
| `canRefresh`, `canDisconnect` | What the viewer may do. `canRefresh` is true only for the holder of an account with a usage read on request (Codex), and for a member subscription only while it is connected and on. The refresh routes apply the same rule |

`sharedEngines` on the team answer lists the engines of the accounts that others share with the viewer now.

The holder's switch is `PATCH …/accounts/:id` `{shared: true | false}`, which answers `{account}`. Anyone else gets 403 `forbidden`, or 404 for an account they can't see. 409 `not_shareable` says why an account can't be shared, and 503 `unavailable` means the host couldn't check it with Claude just now. `GET …/accounts/:id/uses` answers `{uses: [{person, agent, at}]}`, newest first and at most 100, for the holder only. Both work from the hosted page and the phone's relay path once the relay allows the operations `account-share` and `account-uses`.

Usage comes only from supported sources, and no paid call is ever made to measure it:
- Codex (CLI login and member device sign-in): `account/rateLimits/read` from the app-server for that account's home. It is a metadata read with no model turn. Windows are `primary` and `secondary`, with `windowMinutes` from the provider. The read runs:
  - when the account's holder opens Accounts and the last good read is older than 10 minutes, at most 2 accounts per open;
  - on Refresh, which skips the 10 minutes only.
  One read runs per account at a time, and a second caller joins it. After a failure, no read runs for 1 minute, doubling to 30 minutes, or 15 minutes after `rate_limited`, and Refresh waits too. Refresh answers within 10 seconds, with `checking: true` if the read is still running. A member opening Accounts never starts a read of another holder's account. Before the first check, an owner Codex account shows `not_checked`.
- Claude setup tokens: on this harness's credential path the host has no usage read for them: the token is used for inference only. `usage` is `not_reported` and `canRefresh` is false. The only data is what real runs reported in Claude Code's `rate_limit_event`: one window named `observed` per `kind` (the event's `rateLimitType`: `five_hour` has `windowMinutes` 300, `seven_day…` has 10080), each with its own reset and `checkedAt` set to when it was seen. Each window is dropped on its own once its reported reset passes. `usedPercent` is a number only when the provider reported utilization, and a reset time only when the provider gave one. A rejection marks that window `limitReached: true`; its `usedPercent` is the utilization the provider reported with it (a rejection at 42% shows 42), or `null` without one. Account selection is unchanged: a rejected account is skipped until its reset (or 5 minutes when none was given). Older records that stored a rejection as 100 still show 100, because they can't be told apart. A run that reports nothing, or a limit inferred from an error, changes nothing shown. Records written before per-window entries keep the old single window, with unknown usage.
- Claude Code's own host sign-in, and environment variables: `usage: "unsupported"`. The host never reads those credentials.

Duplicates are detected without exposing anything. Claude tokens are compared by an in-memory hash on refresh, and Codex accounts by a hash of the account email.

Provider variables (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`) are reported to the owner by name only, as `not_used_by_agents`. Factory agents never read them. Because Bun loads `.env` into the host process at startup, an entry in a dotenv file looks the same as an exported variable. The host tells them apart by reading the dotenv files Bun loads (`.env`, `.env.<NODE_ENV>`, `.env.local`, `.env.<NODE_ENV>.local`) for those names only. It compares each value with the process value through an in-memory hash. Nothing is loaded, kept or returned.

Claude Code's own sign-in on the host (its Keychain entry on macOS, or `~/.claude/.credentials.json`) is detected by presence only and shown as `claude-code-login`. Agents do not use it: Loxomi runs Claude only with enrolled setup tokens.

**Adding several Claude accounts.** For each account, run `claude setup-token` and sign in as that account. Then run `loxomi accounts enroll <name> [<name>…]` on the host and paste each token at its hidden prompt. Each name becomes one owner account with its own usage. The same text is in `canAdd.claude.hint`, and as `canAdd.claude.steps: [{text, command?}]` with exact copyable commands.

`POST …/accounts/:id/refresh` (and `POST …/subscriptions/:id/refresh`) acts only where the row's `canRefresh` is true, and refuses before any host, probe or provider action: 409 `refresh_unsupported` ("This account doesn't report usage on request. Figures appear here if a run reports them.") for Claude setup tokens, the host sign-in and environment variables; 403 `forbidden` ("Only the account holder can refresh it") for an account the caller doesn't hold, including an Admin or the owner on a member's subscription; 409 `not_connected` for the holder's own subscription while it is turned off or signed out; 404 `not_found` for an unknown or invisible id. The owner adds Claude on the host (`canAdd.claude.method: "cli"`). Everyone can add Codex through the device flow.

### Deleting an account

The More menu of each row in Settings › Accounts has Delete when the row says `canDelete`. It asks first, names the account, and says so when it is the last one agents can run on.

| Row | Request | What it removes |
| --- | --- | --- |
| Stored Claude setup token (`acc_…`) | `DELETE …/accounts/:id` | The entry and its tags in `~/.loxomi/accounts`, the sealed token, its Keychain item and its recorded usage |
| Codex account added to Loxomi (`acc_…`) | `DELETE …/accounts/:id` | The entry, its Codex home and its recorded usage |
| Codex's own login, `codex-local` (`acc_…`) | `DELETE …/accounts/:id` | Nothing of Codex's. Loxomi ignores the login from then on |
| Environment variable (`env_…`) | `DELETE …/accounts/:id` | Nothing outside Loxomi. Loxomi ignores the variable from then on, wherever it is set |
| Claude sign-in (`source: "claude-signin"`) | `DELETE …/usage-signins/:id` | The sign-in Loxomi holds |
| Member subscription (`ms_…`) | `DELETE …/subscriptions/:id`, from anywhere, or `DELETE …/accounts/:id` on this Mac | Disconnects it and deletes its login |

- An ignored account is an empty file named after it in `~/.loxomi/ignored-accounts`. No token or value is written. To use one again, delete that file. For Codex's own login, `lm accounts add codex codex-local` does the same.
- Hosts read these files at every use, so every host on the Mac follows a deletion at once and after a restart. A turn that is already running keeps its credential and finishes. The next one picks another account.
- Adding an account again under the same name works, and starts with no recorded usage.
- `acc_` and `env_` rows are the owner's to delete, on this Mac only. A member gets 404 `not_found`, whatever their role, and nothing is deleted. A relayed request gets 403 `local_only`.
- If the Keychain refuses, the answer is 503 `keychain_locked` and nothing was removed. 409 `conflict` means the account is being changed right now.
- A host started with `--account <name>` for an account that is later deleted has nothing to run on until it is started with another one.

## HTTP

`HarnessServer` mounts the routes for a header bearer only. The contract is in `teamSettingsApi` in [teamCredentials.ts](../packages/cli/src/teamCredentials.ts), and the tests are in [teamCredentials.test.ts](../packages/cli/test/teamCredentials.test.ts). Errors are `{error, code}`. Responses carry `cache-control: no-store` and never include a secret, another member's device code, an account email or a file path.

## Not covered

- The live host binds to loopback. A member on another machine uses LM.app or the hosted page, through the relay and the owner's connector.
- The device-login output and app-server field names are tolerant parsers, tested against a fake client. Check them against a real Codex client before release.
- On a Linux host nothing stops the programs that an organization's Codex or Claude Code settings start on a member's own login.
- A member's own Claude is not offered on a host that isn't a Mac, and Claude setup tokens are the owner's only.
- Claude Code's host sign-in and a `CLAUDE_CODE_OAUTH_TOKEN` variable are shown but not used. To use that account, enroll a setup token as above.
