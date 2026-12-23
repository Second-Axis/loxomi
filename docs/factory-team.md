# Factory team capacity

A loaded Factory has human members, and its capacity is subscriptions only. Every job runs on a Claude or Codex subscription that belongs to the person it runs for. The host keeps the record in `team.db` inside the Factory's private agent directory ([teamCredentials.ts](../packages/cli/src/teamCredentials.ts)).

| Account | Who adds it | Who it runs for | Storage |
| --- | --- | --- | --- |
| Owner's Claude setup token (`claude setup-token`, then `loxomi accounts enroll <name>`) | The owner, on the host | The owner's own turns and the agents working for the owner | Encrypted in the owner's account store, as before |
| Owner's Codex login (`~/.codex`, or `loxomi accounts`) | The owner, on the host | The same | Codex's own login |
| Member Codex subscription ("Sign in with ChatGPT") | Its holder, through the official device flow | Only turns authored by that holder | Codex's own login in a private 0700 `CODEX_HOME` per subscription |

Capacity is holder-only: nobody's subscription runs work for anyone else. Anthropic does not allow routing requests through Free, Pro or Max credentials on behalf of other users ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). OpenAI does not allow sharing account credentials or making an account available to anyone else ([terms of use](https://openai.com/policies/row-terms-of-use/)). A member without their own subscription therefore has no capacity, and the owner's accounts are never lent out.

API keys are not used. `POST …/credentials` returns 409 `subscriptions_only` and reads nothing from the body. Key rows stored before this change remain listed with `usable: false` and `reason: "api_keys_not_used"`. They are never selected or decrypted, and the contributor or an Admin can still withdraw them, which destroys the stored key.

## Roles

`owner` is the host user and cannot be removed. `admin` manages members and any member subscription. `user` connects, disables and disconnects their own. Only the owner changes the capacity setting. Authority always comes from the request's bearer.

Members get a one-time enrollment token from `PUT /factories/:id/members/:member`. `POST /auth` exchanges it for a member bearer, and the token stops working. The member bearer lives in host memory until the host restarts. A new sign-in needs `PUT … {"role", "reissue": true}` from an Admin or the owner, which also invalidates any unused earlier token.

Removing a member:
- revokes their enrollment
- disables their subscriptions
- ends every bearer and live event socket the host issued to them
- fails their queued jobs

Re-adding the same ID mints a new code. Old bearers, old codes and old queued work stay dead, and only a fresh sign-in works. Their subscriptions stay disabled until the holder turns them back on. A turn already running when the member is removed finishes, but the engine re-checks membership before each further attempt.

A member ID is either a username or a lowercase Workspace email:
- Username: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, case kept.
- Email: `^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`, at most 254 characters.

The principal is `{kind: "user", id}` with key `user:<id>`. The host never lowercases IDs or strips tags, so `a+ops@x` and `a@x` are different members, and an email with uppercase letters is rejected. Clients may send one `user:` prefix. In the path the ID is `encodeURIComponent(id)`, and the host decodes it exactly once. For example, `alice+ops@corp.example.com` becomes `alice%2Bops%40corp.example.com`, and a malformed escape returns 400.

## Capacity

| Setting | Work the owner started | Work a member started |
| --- | --- | --- |
| `personal` (default) | Owner's own accounts | Refused |
| `team` | Owner's own accounts | The member's own subscriptions only |
| `pooled` | Owner's own accounts | Refused |

"Work" includes every agent turn delegated from it, at any depth (see below). The pool is read on every selection, and each account is checked again immediately before a child process starts. Disabling, disconnecting or removing a member therefore applies to the next attempt. An unusable account reports `auth`, and with no remaining capacity the turn fails. Work a member started never falls back to the owner's accounts.

### Who pays for agent work

Each turn is billed to its **initiator**: the verified person whose request started the chain.
- A person's own turn: that person. A turn cannot name someone else.
- An agent turn: the initiator the host recorded on the job when it was created. Jobs and tasks created during a turn inherit that turn's initiator. Report, approval and monitor wakes inherit the initiator of the work that caused them. The initiator survives queueing, retries, reassignment and restart. It never comes from tool input, a message body or HTTP JSON.

Selection runs for the initiator, not for the agent. The engine passes it to `Pool.accounts(author, initiator)` and to each launch as `Attempt.initiator`, so a member subscription is checked against its holder again at launch. If the host cannot verify the initiator, its membership, capacity `team` or an available subscription, the turn ends with `turn.completed` `stopReason: "error"` and one of these messages. It is not run on any other account:
- `This agent work has no verified initiator, so it was not run. …`
- `<id> is not an active member of this Factory, so work they started was not run.`
- `Member capacity is off in this Factory, so work <id> started was not run on any account.`
- `<id> has no connected subscription available, so work they started was not run.`
- `No subscription of <id> is available for this work (quota or provider). It was not run on another account.`

An agent message steers into a running turn only when both have the same initiator, and the owner can steer an agent turn only when the owner is its initiator. Otherwise the message waits for its own turn.

## Accounts in Settings

`GET /factories/:id/team` returns `accounts: AccountView[]` and `canAdd`. The host's own accounts are re-discovered at most once a minute, and only after the membership check passes. Their usage and check status are current on every request. Opening Accounts (this GET) also starts the usage checks that are due for the viewer's own accounts (see below).

| Field | Meaning |
| --- | --- |
| `id` | `acc_<16 hex>` for a host account (a hash of the Factory and host key, so no host name or path leaks), `env_<provider>_<n>` for an environment variable (`n` is the variable's fixed place in `ENV_VARIABLES`, so ids don't move when another variable goes), `ms_…` for a member subscription |
| `holder`, `mine` | Who the account belongs to; true when that is the viewer |
| `source` | `setup-token`, `codex-login`, `device-login`, `env` or `claude-code-login` |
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
| `canRefresh`, `canDisconnect` | What the viewer may do. `canRefresh` is true only for the holder of an account with a usage read on request (Codex), and for a member subscription only while it is connected and on. The refresh routes apply the same rule |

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
| Claude sign-in (`source: "claude-signin"` or `"usage-signin"`) | `DELETE …/usage-signins/:id` | The sign-in Loxomi holds |
| Member subscription (`ms_…`) | `DELETE …/accounts/:id` | Disconnects it, as before |

- An ignored account is an empty file named after it in `~/.loxomi/ignored-accounts`. No token or value is written. To use one again, delete that file. For Codex's own login, `lm accounts add codex codex-local` does the same.
- Hosts read these files at every use, so every host on the Mac follows a deletion at once and after a restart. A turn that is already running keeps its credential and finishes. The next one picks another account.
- Adding an account again under the same name works, and starts with no recorded usage.
- `acc_` and `env_` rows are the owner's to delete, on this Mac only. A member gets 404 `not_found`, whatever their role, and nothing is deleted. A relayed request gets 403 `local_only`.
- If the Keychain refuses, the answer is 503 `keychain_locked` and nothing was removed. 409 `conflict` means the account is being changed right now.
- A host started with `--account <name>` for an account that is later deleted has nothing to run on until it is started with another one.

## HTTP

`HarnessServer` mounts the routes for a header bearer only. The contract is in `teamSettingsApi` in [teamCredentials.ts](../packages/cli/src/teamCredentials.ts), and the tests are in [teamCredentials.test.ts](../packages/cli/test/teamCredentials.test.ts). Errors are `{error, code}`. Responses carry `cache-control: no-store` and never include a secret, another member's device code, an account email or a file path.

## Not covered

- The live host binds to loopback. A member on another machine needs a port forward or a future relay.
- The device-login output and app-server field names are tolerant parsers, tested against a fake client. Check them against a real Codex client before release.
- Members connect Claude only if the owner decides how. Today members use Codex device sign-in, and Claude setup tokens are owner-only on the host. A member's setup token would have to be pasted on the shared host, and collecting teammate tokens there is not supported. The smallest supported option for a member who wants Claude is to run their own host with their own setup tokens.
- Claude Code's host sign-in and a `CLAUDE_CODE_OAUTH_TOKEN` variable are shown but not used. To use that account, enroll a setup token as above.
