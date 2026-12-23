# Loxomi Software Factory

Local Next.js App Router client for the owner of one or more running `lm` agent hosts. All application code, configuration and tests live here. No harness source changes are required.

**Current state** — the app keeps its own `package-lock.json`. `npm ci`, the test suite, the typecheck and the production build run in a clean clone. `lm web start` runs the app for the project you call it from.

## Run locally

Use a current Node 22 LTS installation with npm and Bun 1.3 for the fixtures. Run the app as the user who owns the private host registrations. Use this directory as the working directory. Keep the host and port unchanged.

```sh
cd /path/to/loxomi   # your checkout
lm agents status
cd apps/factory-ui
export NEXT_TELEMETRY_DISABLED=1
npm ci --workspaces=false
npm test
npm run typecheck
npm run build
npm start
```

Open [Software Factory](http://127.0.0.1:3410). For development use `npm run dev` instead of the build and start commands. Port 3410 is fixed, so run `lm web stop` first if `lm web` is running. `npm ci --workspaces=false` installs the exact versions in the app's `package-lock.json`. The test scripts use Bun, and some import the harness packages, so run `bun install --frozen-lockfile` at the repository root first. They do not need a running server.

`lm web start` runs this app for whichever project you call it from. `lm agents start` adds its project to the list, with no restart. Reload the page to see it.

Started any other way, the default project is **Loxomi Factory**, rooted two directories above the app. For more projects, use the folder button next to the workspace selector for setup instructions. Set `FACTORY_PROJECTS` in an untracked `.env.local` in this directory to a JSON object of display names and absolute directories. This replaces the default list. The following entry selects only this checkout.

```dotenv
FACTORY_PROJECTS='{"Loxomi Factory":"/absolute/path/to/loxomi"}'
```

Add one entry per authorized workspace, using the exact directory where the host runs. From that directory, check `lm agents status`. If no host exists and you intend to start one, run `lm agents start` there. Restart only the web app after editing the project list. Offline registrations are retried automatically. No filesystem discovery of other projects, pasted tokens or browser-supplied endpoints are needed.

## Features implemented in source

| Area | Behavior |
| --- | --- |
| Workspaces | A server-side allowlist and independent project, session and stream component state. Switching projects clears prior chat, decisions, drafts and subscriptions. State stays in memory. |
| Sessions | Browse the selected host's `/sessions`, open agent histories by stable ID or create a session. History covers sessions served by that host. No direct access to the global SQLite ledger. |
| Live chat | Authenticated WebSocket replay and live events through a streaming HTTP response. Reconnection uses the last complete event ID and deduplicates replay. The latest 150 rows render first. Load older rows on demand. Assistant Markdown with horizontally scrollable tables, copy, tool input and output, failures, turn and engine activity. Thinking bodies omitted. |
| Composer | Enter posts text with `steer: true`. Shift+Enter inserts a newline. `/steer text` uses the explicit steering endpoint. Esc or the stop button posts to `/session/{id}/stop?stream={streamId}` for the owner. Up to four PNG, JPEG, GIF or WebP images of 5 MiB each with text use the image queue. |
| Decisions | Free-form replies and question options in their stream. Pending approvals filtered by session and rechecked before a one-time grant or denial. When available, ledger request and tool call IDs locate the stream and arguments. Older requests may lack that detail. Check the original tool call before approving. |
| Controls | Owner model selection, inspect or set shared and provider-specific effort, branch from main, switch streams, confirmed manual merge. A branch sets a task brief. Send a message there to start a turn. The host controls Git isolation, conflicts and commit behavior. |
| Agents | Roster, wake mode, queue, interrupted and failed counts, permissions and access. Owner controls create, configure, pause and resume. Review is the default in the form. Built-in playbooks and existing access are fixed. A configured `ci-agent` uses the same session, activity and chat workflows. No separate CI backend. |

The Model picker shows the host's list (`choices` from `GET /session/:id/model`, built by `packages/cli/src/models.ts` from what Claude Code and Codex report). Each entry shows the model's real name, its exact ID and its engine, and Auto names what it runs on that host. An older host sends only `choice`, so its five values are named from `savedModels` in `lib/protocol.ts`, for example `opus` as Claude Opus 5.5 (`claude-opus-5-5`). An available choice does not prove which engine served a turn. Look for `ext.engine.model` and `ext.engine.started` in the activity feed. The fixture uses a fake provider. No live model or effort was queried or changed.

## Settings and member sign-in

**Settings** in the sidebar opens the selected workspace's Factory with four sections. The host's `GET /factories/:id/team` supplies every value. Roles and permissions come from its `viewer` and `canManage` fields.

| Section | Behavior |
| --- | --- |
| Models | Every model the host reports, available or not, with its source. |
| Teammates | Members, each person's subscriptions and usage windows. Unknown usage shows as unavailable. Admins add teammates, change roles and remove people. A new teammate's one-time enrollment code appears only in the adding admin's dialog. The owner sets capacity (personal, team or pooled). |
| Resources | Team API keys (Anthropic or OpenAI) any member can share after reading the sharing boundary and consenting. Contributors pause or withdraw their own keys. Admins pause or revoke any key. Keys are sent once and never returned. |
| Accounts | Your own ChatGPT subscriptions, connected through OpenAI's device sign-in. The code and link exist only in the open dialog while sign-in is pending. They're cancelled on close and dropped once final. Subscriptions run only your own jobs and are never pooled. |

Teammates sign in with their enrollment code through **Sign in as a member** in Settings. The Next server exchanges the code with the host's `/auth` and keeps the member bearer only in server memory. The browser gets an opaque `HttpOnly; SameSite=Strict` cookie. A member browser can use Factory settings and team jobs (`POST /factories/:id/jobs`) for its own workspace only. It never uses the owner's token for any route or stream, including after sign-out or expiry. To give this browser owner access again, clear the site's cookies for `127.0.0.1:3410`. Sessions last at most 12 hours and end when the host restarts or rejects the bearer. The app stays loopback-only and has no hosted mode.

## Connection and trust

- `lib/projects.ts` matches `packages/cli/src/agentStore.ts` and `roles.ts`. It hashes the resolved workspace path with SHA-256 and reads only the corresponding owner-private regular file under `~/.loxomi/servers/<hash>.json` on demand. Only HTTP on numeric IPv4 loopback with an explicit port is accepted. Redirects are disabled.
- `app/api/factory/route.ts`, `lib/bridge.ts` and `lib/events.ts` implement a fixed POST operation list. The browser sends project IDs to `/api/factory`. Exact Host and Origin, a custom header, JSON, request size and identifier checks precede routing. The Node server supplies bearer headers on HTTP and WebSocket connections. It omits registration secrets, skill and webhook key paths from roster results. There is no arbitrary proxy, shell, host lifecycle, invite or token exchange endpoint.
- The bridge checks served session membership, stream IDs and roles. The host enforces its own policy, including owner-only routes, tool approvals and subscription restrictions. Driver and viewer controls follow returned roles. This version reads local **owner** credentials. It assumes a trusted single-user workstation. Any local process able to issue matching HTTP requests can act as the owner. Origin checks alone cannot authenticate another local user.
- Treat transcripts and tool output as sensitive. Known credential field names are masked in events and the current bearer is redacted, but free text may contain secrets. No external images, hosted fonts or analytics are needed. Do not expose or tunnel this service. Keep real operations deliberate. Scheduled workers, chat and merges can use quota or change files.
- For future hosting, separate the UI from a local connector. Require authenticated per-user sessions, CSRF protection, workspace membership checks on every command and stream, short-lived scoped credentials, revocation, rate limits and audit records. Use an outbound mutually authenticated channel from each local host. Keep owner secrets and registry access local. Do not forward a shared owner identity to remote clients.

## Design guidance

Use [`addyosmani/frontend-ui-engineering`](https://github.com/addyosmani/agent-skills/blob/main/skills/frontend-ui-engineering/SKILL.md) from `ui-skills` for its emphasis on content hierarchy, keyboard focus and clear status changes. Keep agent navigation compact and give conversation and activity room to read. Keep surfaces white with neutral gray text and icons. Use soft shadows and pale gray fills to separate controls and messages. Avoid enclosing borders, pure black and colored accents. Preserve visible focus rings, selection markers and status labels. Use nonvisual checks unless the owner explicitly requests visual QA for the task.

## UI provenance

[Mantine](https://mantine.dev/) provides the app’s menus, selects, forms, dialogs, navigation, tooltips, drawers, activity accordions and composer controls. The shared provider and component defaults live in `app/ui.tsx`. The root layout imports Mantine’s layered stylesheet before `app/globals.css`. Use `npm test` to check the rendered controls and the existing protocol and Markdown tests.

The chat thread imports [assistant-ui](https://github.com/assistant-ui/assistant-ui) via `@assistant-ui/react` 0.11.x (expected MIT). Its external-store runtime and thread/message primitives let the harness ledger own message order, turn state and replay. The custom composer targets the CLI wire format. [Vercel AI Elements](https://github.com/vercel/ai-elements) was considered for its composable UI, but this app already has a host event protocol and benefits from an external-store adapter. No copied example app or Vercel inference service is used.

Assistant replies use [remark-gfm](https://github.com/remarkjs/remark-gfm) 4.0.1 (MIT) with react-markdown to parse GitHub-style tables, including column alignment and escaped pipes. The renderer keeps raw HTML disabled and constrains wide tables to their own scroll area.

Other declared packages include [Next.js](https://github.com/vercel/next.js) and [React](https://github.com/facebook/react), [react-markdown](https://github.com/remarkjs/react-markdown) and [ws](https://github.com/websockets/ws) (expected MIT), and [Lucide](https://github.com/lucide-icons/lucide) (ISC with upstream icon notices). These links identify the intended upstreams. Verify installed versions, exports, licenses and notices against the lockfile and upstream before distribution.

## Verification and gaps

- `npm test` runs the Bun suites in `tests/`. They cover the bridge (project separation, hostile requests, CLI routes and bodies, roles and decision IDs, agent operations, approval previews and WebSocket adapter framing), the Settings, Queue and member screens, and rendered components in a DOM. `tests/harness.ts` runs against the checkout's real `HarnessServer` router with an in-memory ledger and `FakeProvider`: session creation and listing, branch, pending question, steering, answer, ledger reply, idle interrupt and merge.
- `npm run typecheck` checks the whole app, and `npm run build` makes the production build.
- Server events are ledger-level, with no added token streaming. Polls refresh roster and pending requests. Mutations never auto-retry. A lost acknowledgement can mean the host acted, so check history before resending. The host supplies no archive search or dedicated CI job feed. Use the CLI for invites, host operations, webhook secrets, persistent approval grants and other slash commands. Select a worker directly for effort changes. Only `/steer text` is parsed in the composer.
