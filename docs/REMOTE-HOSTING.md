# Remote access: hosted Factory settings, relay, local connector

Remote access lets invited Factory members manage Factory settings and run team jobs from a phone or a second laptop. Members sign in with a Google Workspace account on the configured domain. The hosted page is the factory UI's own Settings screen (Models, Teammates, Resources, Accounts and the team-job form), served as static files from any HTTPS static host. The repository includes a build for AWS Amplify Hosting.

The Factory host decides membership and role (backend v2: `team_members`, roles owner, admin and user). Every remote request runs as that member, using the member's own host bearer. The owner console (`apps/factory-ui` on 127.0.0.1:3410) stays loopback-only. It's never built for hosting, published or tunneled, and its owner bearer never leaves the home machine.

```
phone / laptop ──HTTPS──▶ static host (Settings UI, public config only)
       │
       └──HTTPS + Google ID token──▶ relay (one small process, TLS in front)
                                        ▲
                                        │ wss, outbound only, connector secret
                              home machine: connector ──▶ Factory host /factories/* (member bearer)
```

| Piece | Where | Holds | Code |
|---|---|---|---|
| Hosted UI | any HTTPS static host; `amplify.yml` builds it on AWS Amplify Hosting | relay URL, OAuth client id, domain (all public) | `amplify.yml`, `customHttp.yml`, `packages/remote/{hosted,web,scripts}` |
| Relay | one always-on container or VM behind TLS | SHA-256 of each connector secret, workspace names | `packages/remote/src/relay.ts` |
| Connector | home machine, next to lm | connector secret (0600 file); Google JWKS cache; member bearers and their Google `sub` pins, in memory only | `packages/remote/src/connector.ts` |

## What a remote member can do

The 16 Settings operations: enroll (one-time pairing), factories, team, capacity, member-set, member-remove, credential-add/toggle/remove, login-start/status/cancel, subscription-toggle/remove/refresh and job. The host applies its own rules to each. Only the owner changes capacity. Admins manage members. Users manage their own keys and subscriptions.

The member Queue has five more operations (host contract in [`factory-task-queue.md`](factory-task-queue.md)). Each maps to exactly one host route:

| Op | Host route | Fields |
|---|---|---|
| `tasks` | `GET /factories/:fid/tasks` | query: `scope` (open\|all), `status`, `tag`, `assignee` |
| `task` | `GET /factories/:fid/tasks/:id` | `id` matching `^[1-9]\d{0,15}$` |
| `task-create` | `POST /factories/:fid/tasks` | `request`, `assignee` (a worker id, required; null refused), `requestKey`, optional `title`, `urgency`, `tags` |
| `task-update` | `PATCH /factories/:fid/tasks/:id` | `revision`, optional `status`, `urgency`, `tags`, `assignee`, `needsOwner`, `result`, `note`, `visibility` |
| `task-message` | `POST /factories/:fid/tasks/:id/messages` | `text`, `requestKey` |

The connector checks shapes and the host's own text limits: 32000 characters for request, result, note and text; 200 for title and requestKey; up to 20 tags. Any other field is rejected with 400 before the host sees the request. Visibility, edit rights and caps are decided by the host alone, and its 403 `forbidden`, 404 `task_not_found`, 409 `conflict` (with the current task) and 201/200 pass through. Task text, results and discussion travel only in the response to the paired member. Logs record only the op and status, plus the member id.

Sessions, conversation events, approvals and agent configuration need the owner bearer, and backend v2 rejects them for members. The relay refuses them with 403 before anything reaches the home machine.

## Security properties (covered by `bun test packages/remote`)

- **Workspace identity, checked twice.** The relay verifies the Google ID token: RS256 signature against Google's JWKS, issuer, audience equal to our client id, and expiry. It also requires `email_verified`, and that both `hd` and the email's domain equal `REMOTE_WORKSPACE_DOMAIN`. Consumer accounts and other workspaces get 401. The relay then forwards the raw token, and the connector verifies it again with its own cached JWKS. Neither side trusts an identity or role field from the other. Frames with extra fields are rejected, and a forged, missing, wrong-audience or expired token gets 401 at the connector.
- **One-time pairing, bound to the verified member.** An owner or admin adds `user:<email>` in Teammates. The host returns a single-use enrollment code (`sau_…`), which the admin passes to the member out of band. The member signs in with Google and enters the code once. The connector posts it to the host's existing `POST /auth`. It keeps the returned member bearer only if the host's `principal` is exactly `user:<verified email>`. The binding is pinned to that Google `sub` and to that workspace. There's no impersonation route and no owner fallback.
- **Pairing statuses** (the contract with the hosted UI): `200 {mode:"member",principal}`; `403 enrollment_required` (not paired, or the pairing was dropped); `403 enrollment_invalid` (an unknown, used or revoked code); `403 enrollment_mismatch` (the code belongs to another member, and the host has consumed it, so the admin re-issues one); `429 enrollment_rate_limited` (5 attempts per member and 30 per workspace in 10 minutes). The only 401 is for an invalid or expired Google token. Host or pairing failures never return 401.
- **Membership and role come from the host only.** The member's own bearer calls `/factories/*`, and the host applies its roles. A non-member of a particular Factory gets the host's 404 `factory_not_found`, and the pairing stays. The relay keeps no roster and asserts no role, so the UI renders from the host's `viewer` and `canManage`.
- **Relay compromise.** Since the connector re-verifies the Google token and pins the `sub`, a compromised relay can't make up an identity. It could replay a live token it saw, for up to that token's lifetime of about an hour, but only as that member and within the member's host role. It holds no bearer, code or owner credential.
- **Every request needs a live Google session.** Signing out or letting the token expire stops access immediately. The pairing isn't tied to a short host TTL, so the admin doesn't need to step in again.
- **Revocation.** An admin removes the member in Teammates (host `DELETE /factories/:id/members/:id`). The member's next request gets 404. The connector confirms with `GET /factories`, which returns `[]`, and then drops the bearer. Later requests get `enrollment_required`, and any outstanding code is revoked. If the host answers 401 to a bearer, that bearer is dropped too. A same email with a different Google `sub` (a recreated account) drops the binding. A host restart or connector restart forgets every bearer, so members pair again with a re-issued code.
- **No owner bearer remotely.** The connector reads only the loopback `base` from `~/.loxomi/servers/<id>.json`, never its token. The fake host in the tests fails the run if it ever sees the owner bearer.
- **No credentials cross the relay.** Credential-named fields (token, secret, keyHash, path, identityToken, enrollmentToken and similar) are dropped from host responses. A contributed API key echoed by the host is replaced by `[redacted]`. Member responses never contain a bearer. The only code a response carries is the one `member-set` returns to the admin who created it. Pairing replies echo nothing back.
- **Nothing secret in the bundle.** The build reads three public variables. It fails if the output contains a loopback address or route (`/api/factory`, `X-Factory`, `127.0.0.1`), a token marker (`sau_`, `sah_`, `ownerToken`, `lxf_member`), a private key, or the value of any secret-named build variable. The ID token is held in page memory only, never in storage or cookies.
- **Fail closed.** The relay refuses to start with any setting missing or malformed: an http origin, a connector hash that isn't exactly 64 lowercase hex characters, or no workspaces. The hosted build fails on a partial or malformed config or without Settings in the UI source. With no values at all it builds the unconfigured page and says so. The connector refuses to start without its own Google verifier settings, a wss relay URL, and a 0600 secret file.
- **Request hygiene.** Bodies are capped at 1 MiB while streaming, whether or not there's a Content-Length, and an oversized upload gets 413 with `Connection: close`. There are no cookies, so there's no CSRF surface, and the relay requires an exact `Origin`. Rate-limit buckets of 240 requests a minute per email are pruned once they expire.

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
GET wss://relay.<domain>/v1/connect
Authorization: Bearer <connector secret>     # the relay compares SHA-256 digests in constant time
X-Connector-Id: home
```

Frames are defined in `packages/remote/src/wire.ts`:
- to the connector: `{t:"req",id,workspace,idToken,body}` and `{t:"cancel",id}`. The connector verifies `idToken` itself.
- from the connector: `{t:"head",id,status,kind}`, `{t:"data",id,chunk}` and `{t:"end",id}`

## Parameters

Hosted build environment (public):

| Variable | Example |
|---|---|
| `REMOTE_RELAY_URL` | `https://relay.<your-domain>` (origin only, https) |
| `REMOTE_GOOGLE_CLIENT_ID` | `<id>.apps.googleusercontent.com`, an OAuth web client. Add the hosted origin as an authorized JavaScript origin. |
| `REMOTE_WORKSPACE_DOMAIN` | `<your-domain>` |

Optional build inputs: `REMOTE_UI_ROOT` (defaults to `apps/factory-ui`; read only), `REMOTE_WEB_OUT` and `BUN_BIN`.

Without any of the three variables, the build reads a public values file with the connector's fields: `relayUrl` (`wss://relay.<your-domain>/v1/connect`), `connectorId`, `googleClientId` and `workspaceDomain`. It uses `REMOTE_PUBLIC_CONFIG=<path>` when set, else `packages/remote/remote.local.json` when present. That file is git-ignored and holds your deployment's values. LM's **Settings › Remote access** switch reads the same file when it turns remote access on. The committed `packages/remote/remote.public.json` has empty values, so a copy of the repository targets no relay or OAuth client until you add yours.

Unconfigured build: `REMOTE_UNCONFIGURED=1`, with all three public variables unset (a partial config is refused), or a build that finds no values anywhere (it says so on stderr). It emits the same `app.js` with an empty `config.js`, no Google script, and a CSP of `connect-src 'none'`. The page shows "This deployment is not configured." and contacts nothing. Use it to publish the genuine client and check hosting before the OAuth client and relay exist; once they do, rebuild configured and redeploy.

The hosted page renders the factory UI's `MemberHome` (Settings | Queue). Queue operations go through the same relay transport and are decoded with the UI's own `lib/tasks.ts`; members post messages without a `kind`.

Relay environment:

| Variable | Notes |
|---|---|
| `REMOTE_WORKSPACE_DOMAIN`, `REMOTE_GOOGLE_CLIENT_ID` | same values as above |
| `REMOTE_ALLOWED_ORIGIN` | origin of the hosted UI, e.g. `https://factory.<your-domain>`. If the page is served at several addresses, list each exact origin, separated by commas; the relay doesn't start if one is malformed |
| `REMOTE_CONNECTORS` | `[{"id":"home","secretSha256":"<64 lowercase hex>","workspaces":[{"id":"<workspaceId>","name":"Loxomi"}]}]` |
| `REMOTE_HOST`, `PORT` | bind address, default `127.0.0.1:8787`; TLS terminates in front |

Connector environment (home machine):

| Variable | Notes |
|---|---|
| `REMOTE_RELAY_URL` | `wss://relay.<your-domain>/v1/connect` |
| `REMOTE_CONNECTOR_ID` | e.g. `home` |
| `REMOTE_WORKSPACES` | `["<workspaceId>"]` |
| `REMOTE_GOOGLE_CLIENT_ID`, `REMOTE_WORKSPACE_DOMAIN` | same values as the relay; the connector verifies tokens itself |
| `REMOTE_CONNECTOR_SECRET_FILE` | default `~/.loxomi/remote/connector.secret`, mode 0600 |

Create the connector secret on the home machine, and give the relay only its hash:

```sh
sh packages/remote/scripts/connector-secret.sh   # prints only secretSha256
```

On first setup it creates `~/.loxomi/remote/connector.secret` (or `REMOTE_CONNECTOR_SECRET_FILE`), mode 0600, with an atomic no-overwrite link. On reruns it keeps a valid existing secret and prints the same hash. It never follows a symlink and never modifies an existing file. For any failure (a symlink, a wrong owner or mode, an empty or multi-line file, a failed `openssl`) it exits non-zero with a reason on stderr and prints no hash.

## Inviting a member

1. An owner or admin adds the member's workspace email in Settings → Teammates, as admin or user. The member id is `user:<lowercase email>`.
2. The host shows a single-use enrollment code. The admin passes it to the member privately.
3. The member opens the hosted page, signs in with Google and enters the code once. If the code is lost, used by the wrong person, or the home host restarts, the admin re-issues one.

## Deployment

The hosted page, the relay and the connector deploy separately.

1. **Google sign-in.** Create a Google OAuth 2.0 **Web** client in the Workspace's Cloud project. Make it **Internal** (Workspace-only), and add the hosted origin as an authorized JavaScript origin.
2. **Hosted page.** Build it with `node packages/remote/scripts/build-web.mjs` and the three public variables (or your `packages/remote/remote.local.json`), then publish `packages/remote/dist`, including its `THIRD_PARTY_NOTICES.txt` (the license notices of every package in the page), to any static host that serves HTTPS, at an address such as `factory.<your-domain>`. The repository's `amplify.yml` runs the same build for AWS Amplify Hosting: connect the repository and branch, keep the repository root as the app root, and add the three public variables and no others.
3. **Relay.** Run `bun packages/remote/src/relay-main.ts` with the relay environment as one always-on process behind TLS at `relay.<your-domain>`. For a small Linux VM, bundle the relay with `bun build packages/remote/src/relay-main.ts --target=bun --outfile relay.js`, then run `node packages/remote/scripts/relay-userdata.mjs relay.js user-data` with `RELAY_HOSTNAME`, `REMOTE_ALLOWED_ORIGIN` and `REMOTE_WORKSPACE_DOMAIN` set. It writes cloud-init user data that installs pinned, checksum-verified Bun and Caddy, with Caddy terminating TLS in front of the relay. The relay stays closed (Caddy answers 503) until `REMOTE_GOOGLE_CLIENT_ID` and `REMOTE_CONNECTORS` are both set. The script writes only public values and secret hashes.
4. **Connector.** On the home machine, put your values in `packages/remote/remote.local.json` and turn on **Settings › Remote access** in LM. LM runs the connector as a child process and stops it when LM exits. To run it by hand, use `bun packages/remote/src/connector-main.ts` with the connector environment. Bearers live only in the connector's memory, so they're gone after a restart.

Local build check, using the same script the hosted build runs:

```sh
REMOTE_RELAY_URL=https://relay.example.com REMOTE_GOOGLE_CLIENT_ID=1-x.apps.googleusercontent.com \
REMOTE_WORKSPACE_DOMAIN=example.com REMOTE_UI_ROOT=apps/factory-ui \
BUN_BIN="$(command -v bun)" node packages/remote/scripts/build-web.mjs
```

## Known gaps and dependencies

- **Host gap: removal doesn't kill the bearer.** Backend v2 answers a removed member's bearer with 404 and `[]`, but it doesn't revoke the `sah_` bearer. The connector drops its copy. However, if an admin re-adds the member before the connector sees the removal, the old bearer works again. Backend should revoke bearers on removal.
- **Re-pairing after restarts.** Bearers are deliberately held in memory only, so a home host or connector restart requires a re-issued code per member.
- **The relay needs a process host.** A static host serves files only. It can't hold the connector's long-lived WebSocket, so the relay needs one small always-on host (a small VM, or a container service that keeps one instance running). `relay-userdata.mjs` covers the VM case.
- **No conversation remotely.** Backend v2 gives members no session access, so sessions, events, approvals and agents stay on the owner's local console.
- **Single relay instance.** Pending requests live in memory. A restart drops in-flight calls, and the connector reconnects with backoff.
- **Mutual authentication.** The connector authenticates with a bearer secret over TLS, and the relay through its TLS certificate. mTLS would be a hardening step.
- **Bun client quirk (test-only).** After the relay stops reading an oversized upload, Bun's fetch client can reuse that socket even though the response says `Connection: close`. The test therefore sends that upload without pooling. Browsers and TLS terminators don't reuse a connection the server closed.
