# Remote access: page, relay and connector

Remote access lets you and invited Factory teammates open LM from a phone or a second laptop. Everyone signs in with Google: accounts of one Google Workspace domain, or, without a domain, only the owner's and teammates' accounts.

It has three parts, and you choose where the first two run:

| Part | What it is | Where it runs | Holds | Code |
|---|---|---|---|---|
| Page | static files: the factory UI, built with your relay's address | served by the relay itself, or by any static host with HTTPS | the relay address, OAuth client id and domain, all public | `packages/remote/{hosted,web,scripts}` |
| Relay | one small Bun process that passes requests to the home machine | your own machine, or any machine or container service that keeps one instance running, behind TLS | SHA-256 of each connector secret, and workspace names | `packages/remote/src/relay.ts` |
| Connector | the child process LM runs beside the Factory host | the home machine | the connector secret (0600 file); Google's public keys; member bearers and their Google `sub` pins, sealed in `members.json` ([what ends them](factory-team.md#restarts-and-removal)) | `packages/remote/src/connector.ts` |

```
phone / laptop ──HTTPS──▶ page (static files, public config only)
       │
       └──HTTPS + Google ID token──▶ relay (one small process, TLS in front)
                                        ▲
                                        │ WebSocket, outbound only, connector secret
                              home machine: connector ──▶ Factory host
```

There are two ways to run it:

- [On your own machine](#run-it-on-your-own-machine): LM runs the relay and serves the page. You bring a public HTTPS address.
- [On hosts of your choice](#run-it-anywhere-else): build one directory and run it wherever you like.

The Factory host decides membership and role. A teammate's request runs as that teammate, with their own host bearer. The owner's requests need an approval you give on the home machine. The owner console (`apps/factory-ui` on 127.0.0.1:3410) stays on loopback: nothing publishes or tunnels it, and its bearer never leaves the home machine. It answers only browsers that you opened with `lm web open`.

## Run it on your own machine

LM can run the relay and serve the page itself, so remote access needs no cloud account. You bring one thing: a public HTTPS address that forwards to a port on this machine. Any reverse proxy or tunnel does it.

```sh
lm remote local start --url https://lm.example.com --owner you@example.com --google-client-id <id>.apps.googleusercontent.com
lm remote local status    # the port to forward, the Google origin to add, and checks through the public address
lm remote local stop      # back to the remote access settings from before, if there were any
```

**Settings › Remote access › Run the relay on this Mac** does the same. LM must be running (`lm agents start`); it starts the relay, then the connector, and restarts either one if it stops. Everything is one address: the page, the relay and the Google origin.

1. **Google sign-in.** Create an OAuth 2.0 client of type **Web application** in any Google Cloud project, and add your public address under **Authorized JavaScript origins**. `status` prints the exact value. For personal Google accounts, choose **External** as the audience; while the app is in testing, add each person as a test user.
2. **Your front.** Forward the public address to `http://127.0.0.1:8787`. It must keep the `Origin` header, accept request bodies up to 28 MB, and pass streamed responses through without buffering. It needs no WebSocket support, because the connector reaches the relay on this machine. For example:
   - Tailscale: `tailscale serve --bg 8787` (your own devices only; the address is the one it prints)
   - Cloudflare Tunnel: `cloudflared tunnel run --url http://127.0.0.1:8787 <tunnel>`
   - Caddy: `lm.example.com { reverse_proxy 127.0.0.1:8787 }`, on separate lines
   - nginx: `proxy_pass http://127.0.0.1:8787; proxy_buffering off; proxy_read_timeout 1h; client_max_body_size 28m;` in a `server` block with your certificate
3. **Yourself.** Open the address, sign in, and ask for owner access. Approve it in **Settings › Remote access** on this machine.

| Option | Meaning |
|---|---|
| `--url` | the public https address. Change it any time by starting again |
| `--port`, `--host` | where the relay listens: `127.0.0.1:8787` by default. Use another `--host` only if your front runs on another machine; anyone who can reach that port then speaks plain HTTP to the relay |
| `--owner EMAIL` | sign-in without a Google Workspace domain: this account, the approved owner and your Factory teammates may sign in, and nobody else |
| `--domain DOMAIN` | sign-in for one Google Workspace domain instead |
| `--google-mac-client FILE` | lets teammates join from LM.app: the JSON file of a second Google client, of type **Desktop app** ([more](#joining-from-lmapp)) |

Later starts reuse the values you leave out. The connector talks `ws://` only to the relay on `127.0.0.1`, and only in this mode; any other relay must be `wss://`.

## Run it anywhere else

The relay and the page are plain files that need nothing from a particular provider. A small virtual machine, a container service or a server at home all work.

**1. Google sign-in.** Create an OAuth 2.0 client of type **Web application** in a Google Cloud project, and add the page's address under **Authorized JavaScript origins**. With a Google Workspace domain, choose **Internal** as the audience.

**2. Your values.** Put them in `packages/remote/remote.local.json`. Git ignores that file. The build reads it, and so does the switch in **Settings › Remote access**.

```json
{ "relayUrl": "wss://lm.example.com/v1/connect", "connectorId": "home", "googleClientId": "<id>.apps.googleusercontent.com", "workspaceDomain": "example.com" }
```

Without a Google Workspace domain, leave out `workspaceDomain` and set `"ownerEmail": "you@example.com"`.

To let teammates join from LM.app, add its Google client now: see [Joining from LM.app](#joining-from-lmapp).

**3. Build.** Run `npm ci` in `apps/factory-ui` once, then:

```sh
bun packages/remote/scripts/build-relay.ts    # writes packages/remote/dist-relay: relay.js and page/
```

`relay.js` is the whole relay in one file and needs only Bun. `page/` is the page, built for your values. Neither holds a secret that protects anything: `config.js` names LM.app's Google client if you added one, and Google treats a desktop app's client secret as public.

**4. The relay's settings.** On the home machine, create the connector secret and print its hash. The relay only ever gets the hash.

```sh
sh packages/remote/scripts/connector-secret.sh       # prints only secretSha256
printf %s "$(pwd -P)" | shasum -a 256                # run in the project: its workspace id
```

Put the settings in a file such as `relay.env`, one per line and without quotes around the values. [Parameters](#parameters) lists them all.

```sh
REMOTE_GOOGLE_CLIENT_ID=<id>.apps.googleusercontent.com
REMOTE_WORKSPACE_DOMAIN=example.com
REMOTE_ALLOWED_ORIGIN=https://lm.example.com
REMOTE_CONNECTORS=[{"id":"home","secretSha256":"<64 hex>","workspaces":[{"id":"<workspace id>","name":"My project"}]}]
```

Without a domain, replace `REMOTE_WORKSPACE_DOMAIN` with `REMOTE_SIGN_IN=invited`.

**5. Run it.** Use the container, or run the file with Bun:

```sh
docker build -f packages/remote/Dockerfile -t lm-relay packages/remote/dist-relay
docker run --env-file relay.env -p 127.0.0.1:8787:8787 lm-relay

bun --env-file=relay.env relay.js                    # with REMOTE_WEB_DIR=<path to page/> in relay.env
```

The host has to provide:

- **Exactly one instance, always on.** The connector's WebSocket and the requests in flight live in the relay's memory. A service that scales to zero or to several instances doesn't work.
- **HTTPS in front.** The relay speaks plain HTTP. Terminate TLS in a reverse proxy or in the platform's own load balancer.
- **WebSockets on `/v1/connect`,** with an idle timeout above 30 seconds.
- **Streaming.** Pass responses through without buffering, keep the `Origin` header, and accept request bodies up to 28 MB.

**6. The home machine.** Turn on **Settings › Remote access** in LM. LM then runs the connector and stops it when LM exits. To run it by hand, use `bun packages/remote/src/connector-main.ts` with the connector's [settings](#parameters).

### Check it

These answers show the relay is up and refuses what it should:

| Request | Answer |
|---|---|
| `GET /healthz` | 200 |
| `GET /v1/session` with the page's `Origin` and no sign-in | 401 |
| `GET /v1/session` with any other `Origin` | 403 |
| `GET /v1/connect` with a wrong secret | 401 |

Then open the page and sign in. A page that loads isn't proof that sign-in works: if Google's button reports an origin error, add the page's exact address to the OAuth client.

### Serve the page from a static host

The page and the relay can have separate addresses. Publish everything in `page/`, including `THIRD_PARTY_NOTICES.txt` (the license notices of the packages in the page), and set `REMOTE_ALLOWED_ORIGIN` to the page's address. Leave `REMOTE_WEB_DIR` unset if you run `relay.js` yourself. If the page has several addresses, list each one in `REMOTE_ALLOWED_ORIGIN` and add each to the OAuth client.

The relay sends these headers with the page. Have your static host send them too:

```http
X-Frame-Options: DENY
Content-Security-Policy: frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: no-cache
Cross-Origin-Opener-Policy: same-origin-allow-popups
```

The rest of the Content-Security-Policy is already in `index.html`. Consider `Strict-Transport-Security` as well if the whole domain is HTTPS only.

### Update it

Build again, replace the files and restart the relay. Requests in flight are dropped, and the connector reconnects by itself.

## Owner access

Signing in as yourself isn't enough to act as the owner. On the page, ask for owner access; it shows a 6-digit code. Then approve the request with the same code on the home machine, in **Settings › Remote access**. An unanswered request expires after 10 minutes. An approval covers that Google account and that project for 30 days, and you can revoke it in the same place at any time.

The approved owner gets the factory UI itself: sessions, agents, the Queue, approvals and settings. Approving owner access, turning remote access on or off and running the relay stay on the home machine. The full list is `OWNER_OPS` in `packages/remote/src/policy.ts`.

## Agents that run elsewhere

With remote access on, LM's [MCP server](mcp-server.md) also has an address on the internet, `https://<relay address>/mcp`. An agent on another computer or in another product needs only this address. **Settings › Connections** shows it. LM that runs its own relay has it right away. A relay with a separate page needs `REMOTE_PUBLIC_URL` ([Parameters](#parameters)).

### Sign in

1. The person gives their agent the address, for example `claude mcp add --transport http lm https://lm.example.com/mcp` or `codex mcp add lm --url https://lm.example.com/mcp`, and starts its sign-in.
2. The browser opens the page. They sign in with Google, see which program asks, choose the main agent (their own Orchestrator is preselected) and press **Connect**. An owner can choose another of their projects that is open on the home machine.
3. From then on the connection renews itself. It lasts until someone removes it in **Settings › Connections**.

It follows the MCP authorization specification of 2026-07-28: OAuth 2.1 with PKCE, metadata at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`, client ID metadata documents, and registration at `/oauth/register` for clients without one. A program that registers itself can pick any name, so the page then says that nobody confirmed the name.

### A key instead

For a program without a browser, add a connection in **Settings › Connections** and choose **With an address and a key**. The key is shown once, belongs to that connection and works until it is removed.

### What a connection reaches

One person's requests in one project, with their rights. The home machine looks the connection up on every request. When it is removed, or its person leaves the Factory, its next request gets 401. Only the owner and active teammates can connect.

- An access token works for an hour. A renewal token is replaced each time it is used. Using an old one again later removes the connection, because somebody then has a copy.
- A sign-in code works once, for two minutes, and only for the program, the way back and the PKCE proof that it was made for. A second use removes the connection that the first one made.
- LM keeps only hashes of all of these, on the home machine, in the project's `outside.db`.

### When the home machine can't be reached

The relay answers at once by itself. The agent keeps its tools, and a call says that the computer is off, or that LM isn't running for the project, and that nothing was sent. If the line breaks after a message has left, the answer says so and asks the agent to send it again with the same `request_id`. LM does nothing twice. A connection that has to renew at that moment gets a stopgap for one minute that opens nothing, so the person isn't asked to sign in again.

### What the relay sees and keeps

Messages, answers and tokens pass through the relay's memory, protected by TLS on both ways but readable to the relay itself, like everything else in remote access. It stores nothing. In memory it has:

| What | How long |
|---|---|
| the requests that are being answered | until the answer has gone, 25 seconds or so at most |
| SHA-256 hashes of secrets, and network addresses, to count requests | a minute |
| the public description of a program that signs in (name, addresses to return to) | ten minutes |

Its log has one line per request with the first 16 characters of the project's id, the status and the time it took. It has no text, token, code or key.

### Your front

`/mcp`, `/oauth/*` and `/.well-known/*` go to the relay with everything else. An answer can take 25 seconds, so allow a minute. A static page host can't carry this address, even one that forwards paths: AWS Amplify, for example, cuts a forwarded request off after 15 seconds and sends it a second time. If the address should have the page's name, let the relay serve the page (`REMOTE_WEB_DIR`) under that name.

### Try it

`bun packages/cli/test/mcp-real-run.ts claude` (or `codex`) runs the installed Claude Code or Codex against a throwaway LM, relay and page on this machine, with stand-ins for Google and the models: sign-in, renewal, restarts, a computer that is off, a key, a removed connection and a removed teammate. It takes one to two minutes and touches none of your accounts.

## What a remote member can do

The Settings operations: enroll (one-time pairing), factories, team, capacity, member-set, member-remove, credential-add/toggle/remove, login-start/status/cancel, subscription-toggle/remove/refresh and job. The host applies its own rules to each. Only the owner changes capacity. Admins manage members. Users manage their own keys and subscriptions.

Members also read and write in the agents' chats and answer the questions that are theirs ([rules](factory-team.md#teammates-in-agent-chats)). The owner's Orchestrator chat stays closed to them. The operations are `MEMBER_CHAT_OPS` in [policy.ts](../packages/remote/src/policy.ts).

The member Queue has five more operations (host contract in [`factory-task-queue.md`](factory-task-queue.md)). Each maps to exactly one host route:

| Op | Host route | Fields |
|---|---|---|
| `tasks` | `GET /factories/:fid/tasks` | query: `scope` (open\|all), `status`, `tag`, `assignee` |
| `task` | `GET /factories/:fid/tasks/:id` | `id` matching `^[1-9]\d{0,15}$` |
| `task-create` | `POST /factories/:fid/tasks` | `request`, `assignee` (a worker id, required; null refused), `requestKey`, optional `title`, `urgency`, `tags` |
| `task-update` | `PATCH /factories/:fid/tasks/:id` | `revision`, optional `status`, `urgency`, `tags`, `assignee`, `needsOwner`, `result`, `note`, `visibility` |
| `task-message` | `POST /factories/:fid/tasks/:id/messages` | `text`, `requestKey` |

The connector checks shapes and the host's own text limits: 32000 characters for request, result, note and text; 200 for title and requestKey; up to 20 tags. Any other field is rejected with 400 before the host sees the request. Visibility, edit rights and caps are decided by the host alone, and its 403 `forbidden`, 404 `task_not_found`, 409 `conflict` (with the current task) and 201/200 pass through. Task text, results and discussion travel only in the response to the paired member. Logs record only the op and status, plus the member id.

The owner's own sessions, the owner's approvals and agent configuration belong to the owner. The host refuses them for members.

## Security properties (covered by `bun test packages/remote`)

- **Workspace identity, checked twice.** The relay verifies the Google ID token: RS256 signature against Google's JWKS, issuer, audience equal to our client id, and expiry. It also requires `email_verified`, and that both `hd` and the email's domain equal `REMOTE_WORKSPACE_DOMAIN`; consumer accounts and other workspaces get 401. With `REMOTE_SIGN_IN=invited` there is no domain check at the relay. The connector then admits only the owner's account and the Factory's active teammates, and answers everyone else with 403 `not_invited`. The relay then forwards the raw token, and the connector verifies it again with its own cached JWKS. Neither side trusts an identity or role field from the other. Frames with extra fields are rejected, and a forged, missing, wrong-audience or expired token gets 401 at the connector.
- **One-time pairing, bound to the verified member.** An owner or admin adds `user:<email>` in Teammates. The host returns a single-use enrollment code (`sau_…`), which the admin passes to the member out of band. The member signs in with Google and enters the code once. The connector posts it to the host's existing `POST /auth`. It keeps the returned member bearer only if the host's `principal` is exactly `user:<verified email>`. The binding is pinned to that Google `sub` and to that workspace. There's no impersonation route and no owner fallback.
- **Pairing statuses** (the contract with the hosted UI): `200 {mode:"member",principal}`; `403 enrollment_required` (not paired, or the pairing was dropped); `403 enrollment_invalid` (an unknown, used or revoked code); `403 enrollment_mismatch` (the code belongs to another member, and the host has consumed it, so the admin re-issues one); `429 enrollment_rate_limited` (5 attempts per member and 30 per workspace in 10 minutes). The only 401 is for an invalid or expired Google token. Host or pairing failures never return 401.
- **Membership and role come from the host only.** The member's own bearer calls `/factories/*`, and the host applies its roles. A non-member of a particular Factory gets the host's 404 `factory_not_found`, and the pairing stays. The relay keeps no roster and asserts no role, so the UI renders from the host's `viewer` and `canManage`.
- **Relay compromise.** Since the connector re-verifies the Google token and pins the `sub`, a compromised relay can't make up an identity. It could replay a live token it saw, for up to that token's lifetime of about an hour, but only as that member and within the member's host role. It holds no bearer, code or owner credential.
- **Every request needs a live Google session.** Signing out or letting the token expire stops access immediately. The pairing isn't tied to a short host TTL, so the admin doesn't need to step in again.
- **Revocation.** An admin removes the member in Teammates (host `DELETE /factories/:id/members/:id`). The member's next request gets 404. The connector confirms with `GET /factories`, which returns `[]`, and then drops the bearer. Later requests get `enrollment_required`, and any outstanding code is revoked. If the host answers 401 to a bearer, that bearer is dropped too. A same email with a different Google `sub` (a recreated account) drops the binding. The host ends a removed member's bearers for good, also when the same person is added again. A restart of the host or the connector ends no pairing ([what is kept where](factory-team.md#restarts-and-removal)).
- **The owner bearer stays home.** For members, the connector reads only the loopback `base` from `~/.loxomi/servers/<id>.json`, never its token, and the fake host in the tests fails the run if a member's request carries the owner bearer. For an approved owner, the connector's process reads the bearer for each request to the host and removes it from every reply.
- **No credentials cross the relay.** Credential-named fields (token, secret, keyHash, path, identityToken, enrollmentToken and similar) are dropped from host responses. A contributed API key echoed by the host is replaced by `[redacted]`. Member responses never contain a bearer. The only code a response carries is the one `member-set` returns to the admin who created it. Pairing replies echo nothing back.
- **Nothing secret in the bundle.** The build reads three public variables. It fails if the output contains a loopback address or route (`/api/factory`, `X-Factory`, `127.0.0.1`), a token marker (`sau_`, `sah_`, `ownerToken`, `lxf_member`), a private key, or the value of any secret-named build variable. The ID token is held in page memory only, never in storage or cookies.
- **Fail closed.** The relay refuses to start with any setting missing or malformed: an http origin, a connector hash that isn't exactly 64 lowercase hex characters, or no workspaces. The hosted build fails on a partial or malformed config or without Settings in the UI source. With no values at all it builds the unconfigured page and says so. The connector refuses to start without its own Google verifier settings, a `wss://` relay URL (`ws://` only for the relay LM runs on the same machine), and a 0600 secret file.
- **Request hygiene.** Bodies are capped at 28 MiB while streaming, whether or not there's a Content-Length, and an oversized upload gets 413 with `Connection: close`. There are no cookies, so there's no CSRF surface, and the relay requires an exact `Origin`. Rate-limit buckets of 240 requests a minute per email are pruned once they expire.

## Logs

The relay and the connector both log JSON lines: `auth.denied`, `op.refused`, `op.forward`, `op.done`, `op.failed`, `member.enrolled`, `member.unpaired`, `member.dropped`, `connector.denied`, `connector.open`/`close`, `relay.open`. **The logs record member emails and member ids** (`user:<email>`), together with the workspace, operation and status. They never record ID tokens, bearers, enrollment codes, API keys or the connector secret (the tests assert this). Bearer values, JWT-shaped strings and known secrets are redacted before writing. Treat the logs as personal data: keep them private, and set retention to match.

## Wire

Browser to relay (`Authorization: Bearer <google id_token>`, `Origin: <REMOTE_ALLOWED_ORIGIN>`):

```http
GET  /v1/session   -> {"email":"a@<domain>","workspaces":[{"id":"<workspaceId>","name":"Loxomi","online":true}]}
POST /v1/factory   {"op":"enroll","project":"<workspaceId>","enrollmentToken":"sau_…"} -> {"mode":"member","principal":"user:a@<domain>"}
POST /v1/factory   {"op":"team","project":"<workspaceId>","factory":"<factoryId>"} -> host JSON (credential fields removed)
```

`project` is the workspace id: the 64-hex SHA-256 of the workspace path, the same id the factory UI and `~/.loxomi/servers/<id>.json` use. `factory` is the host Factory id inside that workspace.

Connector to relay (one outbound WebSocket):

```http
GET wss://<relay address>/v1/connect
Authorization: Bearer <connector secret>     # the relay compares SHA-256 digests in constant time
X-Connector-Id: home
```

Frames are defined in `packages/remote/src/wire.ts`:
- to the connector: `{t:"req",id,workspace,idToken,body}` and `{t:"cancel",id}`. The connector verifies `idToken` itself.
- from the connector: `{t:"head",id,status,kind}`, `{t:"data",id,chunk}` and `{t:"end",id}`
- for [agents that run elsewhere](#agents-that-run-elsewhere), only between a relay and a connector that both know them: `{t:"hello",mcpUrl}` and `{t:"mcp",id,project,path,headers,body}` to the connector, `{t:"answer",id,status,type,text}` or `{t:"away",id}` from it. An older relay or connector on either side keeps working without them.

## Joining from LM.app

LM.app signs people in through the normal browser with a Google client of its own. Without that client, teammates can join on the page only.

1. In the Google Cloud project that has the page's client, create an OAuth 2.0 client of type **Desktop app** and download its JSON file.
2. Add it to your settings:
   - Relay on this machine: `lm remote local start --google-mac-client <file>`. Later starts keep it, as long as the page's client stays the same.
   - Any other host: `bun packages/remote/scripts/mac-client.ts <file> --page https://lm.example.com`. It adds `nativeClientId`, `nativeClientSecret` and `pageUrl` to `packages/remote/remote.local.json` and makes that file private to you.
3. Delete the downloaded file.
4. On any other host, build and publish the page again, set `REMOTE_GOOGLE_NATIVE_CLIENT_ID` on the relay and restart it. Then turn **Settings › Remote access** off and on, so that the connector takes the new values.

| Field | Where it goes |
|---|---|
| `nativeClientId` | `config.js`, the relay and the connector. Both accept sign-ins from this client beside the page's, with the same checks: Google's signature, issuer, expiry, verified email, Workspace domain and membership |
| `nativeClientSecret` | `config.js` only, for LM.app. The relay and the connector never get it |
| `pageUrl` | `connector.json`. The code for a new teammate names this address, so that a new LM.app finds your Factory |

`config.js` is public, so anyone can read both client values. Google says a desktop app can't keep its secret confidential, and it opens nothing by itself: the person still signs in with Google and still needs a code from you. The web client's secret must never go there. The build, the command and the script all refuse the page's own client, and the last two refuse a web client's file.

LM.app reads `config.js` without signing in, so keep it reachable for everyone.

## Parameters

Page build (public values):

| Variable | Example |
|---|---|
| `REMOTE_RELAY_URL` | `https://lm.example.com`: the relay's address (origin only, https) |
| `REMOTE_GOOGLE_CLIENT_ID` | `<id>.apps.googleusercontent.com`, an OAuth web client with the page's address as an authorized JavaScript origin |
| `REMOTE_WORKSPACE_DOMAIN` | `example.com`, or leave it unset and set `REMOTE_SIGN_IN=invited` |
| `REMOTE_GOOGLE_NATIVE_CLIENT_ID`, `REMOTE_GOOGLE_NATIVE_CLIENT_SECRET` | optional: LM.app's own Google client, of type Desktop app |

Optional build inputs: `REMOTE_UI_ROOT` (defaults to `apps/factory-ui`; read only) and `BUN_BIN`. To build only the page, run `node packages/remote/scripts/build-web.mjs`; it writes `packages/remote/dist`, or `REMOTE_WEB_OUT`.

Every build checks its page before it reports success (`packages/remote/scripts/hosted-load.ts`): no name in `app.js` is missing, and the page starts. LM.app and the npm package build their page the same way. Bun before 1.4.1 can drop code by chance on a busy computer and still report success ([oven-sh/bun#40606](https://github.com/oven-sh/bun/issues/40606)). If the build fails with "is used and never defined", run it again. The broken file is kept in `packages/remote/.broken-pages`.

Without any of these variables, the build reads a public values file with the connector's fields: `relayUrl` (`wss://lm.example.com/v1/connect`), `connectorId`, `googleClientId`, and `workspaceDomain` or `ownerEmail`. It uses `REMOTE_PUBLIC_CONFIG=<path>` when set, else `packages/remote/remote.local.json` when present. That file is git-ignored and holds your deployment's values. LM's **Settings › Remote access** switch reads the same file when it turns remote access on. The committed `packages/remote/remote.public.json` has empty values, so a copy of the repository targets no relay or OAuth client until you add yours.

Unconfigured page: `REMOTE_UNCONFIGURED=1` with none of the three variables set (a partial config is refused), or a build that finds no values anywhere (it says so on stderr). It has the same `app.js`, an empty `config.js`, no Google script, and a CSP of `connect-src 'none'`. It shows "This deployment is not configured." and contacts nothing. Use it to check a static host before the OAuth client and relay exist. `build-relay.ts` refuses to build without values.

Relay:

| Variable | Notes |
|---|---|
| `REMOTE_WORKSPACE_DOMAIN`, `REMOTE_GOOGLE_CLIENT_ID` | same values as above |
| `REMOTE_GOOGLE_NATIVE_CLIENT_ID` | optional: LM.app's own Google client ID, whose sign-ins the relay then accepts too. Never its secret |
| `REMOTE_SIGN_IN` | `invited` instead of a domain: the relay checks the Google account, and the connector admits only the owner and Factory teammates |
| `REMOTE_WEB_DIR` | optional: the built page's directory. The relay then serves the page itself, so page and relay share one address. The container sets it |
| `REMOTE_ALLOWED_ORIGIN` | the page's address, e.g. `https://lm.example.com`. If the page is served at several addresses, list each exact origin, separated by commas; the relay doesn't start if one is malformed. Agents that sign in are sent to the first one |
| `REMOTE_PUBLIC_URL` | the relay's own address, e.g. `https://relay.example.com`. It turns on the MCP address for [agents that run elsewhere](#agents-that-run-elsewhere). A relay that serves the page uses the page's address if this is unset |
| `REMOTE_CONNECTORS` | `[{"id":"home","secretSha256":"<64 lowercase hex>","workspaces":[{"id":"<workspaceId>","name":"Loxomi"}]}]` |
| `REMOTE_HOST`, `PORT` | bind address, default `127.0.0.1:8787` (`0.0.0.0:8787` inside the container); several addresses separated by commas; TLS terminates in front |

Connector (home machine). LM sets these from its own settings; you need them only to run the connector by hand:

| Variable | Notes |
|---|---|
| `REMOTE_RELAY_URL` | `wss://lm.example.com/v1/connect` |
| `REMOTE_CONNECTOR_ID` | e.g. `home` |
| `REMOTE_WORKSPACES` | `["<workspaceId>"]` |
| `REMOTE_GOOGLE_CLIENT_ID`, `REMOTE_GOOGLE_NATIVE_CLIENT_ID`, `REMOTE_WORKSPACE_DOMAIN` | same values as the relay; the connector verifies tokens itself |
| `REMOTE_OWNER_EMAIL` | without a domain: the Google account that may ask for owner access |
| `REMOTE_CONNECTOR_SECRET_FILE` | default `~/.loxomi/remote/connector.secret`, mode 0600 |

`connector-secret.sh` creates `~/.loxomi/remote/connector.secret` (or `REMOTE_CONNECTOR_SECRET_FILE`), mode 0600, with an atomic no-overwrite link. On reruns it keeps a valid existing secret and prints the same hash. It never follows a symlink and never modifies an existing file. For any failure (a symlink, a wrong owner or mode, an empty or multi-line file, a failed `openssl`) it exits non-zero with a reason on stderr and prints no hash.

## Inviting a member

1. An owner or admin adds the member's Google account email in Settings → Teammates, as admin or user. The member id is `user:<lowercase email>`.
2. The host shows a single-use enrollment code. The admin passes it to the member privately. With a [Google client for LM.app](#joining-from-lmapp), it is one message with the download link, the steps and the code.
3. In LM.app the member chooses **Join a Team…** and pastes the message ([how it works](factory-team.md#joining-from-lmapp)). Without LM.app the member opens the page, signs in with Google and enters the code once. If the code is lost or used by the wrong person, the admin re-issues one. A restart of LM needs no new code.

## Known gaps and dependencies

- **Single relay instance.** Pending requests live in memory. A restart drops in-flight calls, and the connector reconnects with backoff.
- **Mutual authentication.** The connector authenticates with a bearer secret over TLS, and the relay through its TLS certificate. mTLS would be a hardening step.
- **Bun client quirk (test-only).** After the relay stops reading an oversized upload, Bun's fetch client can reuse that socket even though the response says `Connection: close`. The test therefore sends that upload without pooling. Browsers and TLS terminators don't reuse a connection the server closed.
