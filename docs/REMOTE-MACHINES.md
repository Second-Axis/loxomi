# Remote machines

LM runs on other computers over SSH, the way Claude Code's SSH connections do. You add a machine once, by picking a Host from your ssh config or typing `user@host[:port]`. LM asks you to trust its host key and asks for a password if the login needs one, then checks the machine and sets LM up there only after you confirm. After that it opens any project directory on the machine. The machine needs only SSH and a POSIX shell: LM brings Bun and itself, user-local and without sudo. Remote projects show in this Mac's own LM web app, and phones reach every machine and project through this Mac's LM.

The typed contract is `packages/cli/src/machines/contract.ts` (version 1). The JSON Schema for the remote-client operations is `docs/remote-machines.schema.json`. Changes are additive only.

## Security

- LM runs the system `ssh` with your own `~/.ssh/config`, keys and agent. Every command, forward and control call runs with `BatchMode=yes`. Only the link's one master connection, and only when a person is there to answer (`connect --interactive`, the desktop app, or a terminal), runs with `BatchMode=no`. That connection uses `SSH_ASKPASS` with `SSH_ASKPASS_REQUIRE=force`, pointing at LM's helper (`packages/cli/src/machines/askpass.ts`).
- The helper passes each ssh question to the link over its unix socket. The link turns it into a `prompt` event and waits for an answer from the person. Passwords, passphrases and one-time codes stay in the link process's memory for that link, so a reconnect doesn't ask again. They go to ssh through the helper's stdout. They are never written to a file, a log, the ledger, a status file or any process's arguments, and they are cleared when the link ends. With nobody there to answer, LM answers nothing and reports `auth_failed` or `host_key_unknown`. Cancelling ends the attempt: ssh isn't asked again.
- Host keys are always verified. LM never sets `StrictHostKeyChecking=no` or `accept-new`. For an unknown key, the `prompt` event carries the key type and SHA256 fingerprint. Only Trust answers it, and LM answers ssh with that exact fingerprint, so ssh refuses any other key. ssh records the trusted key in the `known_hosts` file your ssh config names. `lm machines trust` does the same without a password login: it fetches the key into a throwaway file, compares the fingerprint and only then appends it.
- A changed host key is refused and never accepted automatically. The error (`host_key_changed`, fix `replace-host-key`) carries `hostKey` with the new fingerprint and the saved ones, plus the exact `ssh-keygen -R` command. `lm machines replace-host-key NAME --fingerprint <new>` (or the desktop app's 'Replace the saved key' confirmation) fetches the key again and checks that it still matches. It then backs up `known_hosts` to `known_hosts.lm-backup-<time>`, removes the old entry and adds the new one. On a mismatch it saves nothing.
- Key login: after a password login LM offers `key-login-offer`. With consent it appends one public key to the machine's `~/.ssh/authorized_keys`, sent over stdin and added only once. It then checks a key-only login and saves the key as the machine's identity file. It uses a key you already have or, only if you ask, creates LM's own `~/.ssh/lm_ed25519`. LM never copies a private key anywhere.
- LM never copies private keys, Claude credential files, refresh tokens or setup tokens to a remote. Only short-lived access tokens may go there, and only through a `LinkHook` (below).
- Remote LM processes listen on the remote's loopback only. LM reaches them through SSH local forwards bound to `127.0.0.1` on this Mac.

## Command line

```sh
lm machines hosts                         # the Host entries in ~/.ssh/config and its Include files
lm machines add devbox                    # an ~/.ssh/config Host alias
lm machines add me@10.0.0.5:2222 --name lab --identity-file ~/.ssh/id_ed25519 --jump bastion
lm machines add me@10.0.0.5 --name lab --write-ssh-config   # also appends a Host block (backed up first)
lm machines edit lab --name "Lab box" --target me@10.0.0.5:2200   # keeps the id; --no-identity-file, --no-jump
lm machines test lab                      # connect (asking if needed), check, detach
lm machines list
lm machines check lab                     # read-only probe: tools, LM version, setup plan
lm machines connect lab ~/src/app         # asks before first-time setup, prints the local URL
lm machines connect lab ~/src/app --setup # confirms setup up front
lm machines projects lab                  # every LM project on that machine, with status
lm machines disconnect lab --stop-remote  # also stops the remote LM host and web UI
lm machines remove lab
lm machines keys                          # this Mac's SSH keys (public parts, fingerprints)
lm machines key-create                    # LM's own ~/.ssh/lm_ed25519, after you confirm
lm machines key-install lab --key ~/.ssh/id_ed25519   # or --create; set up key login
lm machines trust lab                     # show an unknown host key's fingerprint and record it
lm machines replace-host-key lab --fingerprint SHA256:…   # replace a changed key you checked
```

In a terminal, LM asks there: it shows a host key's fingerprint and asks whether to trust it, reads a password with no echo, lists the setup steps before running them, and after a password login asks whether to set up key login. `connect --ui` chooses where the project shows: `local` (default) lists it in this Mac's `lm web` app (`http://127.0.0.1:3410/?project=<uiProject>`), `none` only opens it (the desktop app shows it in its own web app), and `remote` forwards the machine's own web UI as before task 120, which needs Node.js and npm there.

With `--json --interactive` (the desktop app), questions are `prompt` events and answers are `PromptAnswer` lines on stdin, one JSON object per line: `{"type":"answer","id":…,"trust":true}` for a host key, `{"type":"answer","id":…,"secret":"…"}` for a password, `{"type":"cancel","id":…}`, `{"type":"setup","confirm":true}` after a `setup-required` event, and `{"type":"install-key","key":"<path>"}` or `{"type":"install-key","create":true}` after a `key-login-offer`. stdin lines are never echoed or logged. End of stdin cancels open questions and then detaches.

A failure carries a plain `message` and, where LM can act on it, `fix`. `retry` covers an unreachable host, a wrong password, no internet or a full disk. `trust-host-key` and `replace-host-key` are for host keys, `set-up-key-login`, `install-lm` and `update-lm` are for keys and setup, and `edit-machine` is for an address no computer answers to. `command` holds a shell command only where no in-app action exists.

`connect` stays in the foreground. It prints the state changes and the URL, reconnects after a drop with backoff (1 s doubling to 30 s), and on Ctrl-C, SIGTERM or end of stdin it detaches. Remote work keeps running after a disconnect unless you pass `--stop-remote`.

`disconnect --stop-remote` stops the LM hosts of the projects opened on that machine (now or before, from its recent projects), of projects a remote client reached there, and the remote web UI. It works whether or not the machine is connected: with no link running, it connects just long enough to do it. `--json` answers `{ok:true, machine, stoppedRemote}`, where `stoppedRemote` says whether anything was running and was stopped.

### How a connection lives

Each connected machine has one link process on this Mac (`lm machines daemon <id>`, started on demand, logging to `~/.loxomi/logs/machine-<id>.log`). It owns one OpenSSH master connection (`ControlMaster`, socket in `~/.loxomi/machines/run/`), and every probe, setup step, remote command and port forward runs over it. Its state is in `~/.loxomi/machines/run/<id>.json`, and other LM processes talk to it over the unix socket `<id>.sock` beside it.

The link stays up while it has a holder: a running `connect`, or a remote client's `machine-connect` or `machine-setup`, which pins it until `machine-disconnect`. Five seconds after the last holder leaves, an unpinned link closes its forwards and its ssh master and exits. It never stops the remote LM unless asked (`--stop-remote`, or `stopRemote: true`).

After a drop (the master dies, or a keepalive fails for 30 s), the link reconnects with backoff, then re-creates every forward on the same local ports. While it is down, the local URL answers 502 with a plain message.

Every command takes `--json`. One-shot commands print one JSON value (`{"ok":true,…}` or `{"ok":false,"error":{code,message,at}}`). `connect --json` prints one `ConnectionEvent` per line. `setup --json` prints its progress as `ConnectionEvent` lines too, then the result as its last line. Exit codes: 0 ok, 1 error, 2 usage, 3 setup required.

### Desktop app flow

1. `lm machines list --json` to draw the Machines area. Use `hosts --json` for the add picker, and `add`, `edit` and `remove` as the owner asks.
2. Connect: spawn `lm machines connect <id> <path> --json --interactive --ui none` and read lines. `step` events (`connect`, `check`, `setup`, `start`, `open`, each `running`, `done`, `failed` or `skipped`) drive the progress list.
3. A `prompt` event asks the owner: Trust for a host key (show `keyType` and `fingerprint`), or a password field. `retry: true` means the last answer was refused. Write the `PromptAnswer` line to the process's stdin. The secret goes nowhere else.
4. A `setup-required` event lists `check.steps` and `check.blockers`. After the owner confirms, write `{"type":"setup","confirm":true}`. It is the same process, so the password is asked only once.
5. A `key-login-offer` after a password login offers 'Set up key login'. Write `install-key` and watch for `key-login` `done` or `failed`.
6. On `ready`, add `"<project> — <machine name>": {"machine": "<id>", "path": "<remote path>"}` to the web app's project list (`LM_PROJECTS_FILE`), then open `/?project=<open.uiProject>` on the app's own web port. Keep the process running while the window is open, because its link carries the web app's requests to the remote host.
7. To close, send SIGTERM or close stdin. Expect a `closed` event and exit 0.

An error with `fix: "replace-host-key"` shows `error.hostKey` (old and new fingerprints) and runs `replace-host-key --fingerprint <new> --yes --json` only after an explicit confirmation.

**Projects in this Mac's web app (`--ui local` and `none`).** A web project list entry `{"machine": "<id>", "path": "<remote path>"}` (contract `RemoteProjectEntry`) has the id `remoteProjectId(machine, path)` = sha256 of `"lm-machine\n" + machine + "\n" + path`. The browser gets the id, the name and the machine, never the path. The web app reaches that project's host through the machine's link (`POST /host` on `~/.loxomi/machines/run/<id>.sock`). The link starts the host if needed and returns a loopback forward plus the owner token, which stays in memory. Every host request for such a project is marked `x-loxomi-remote: 1`, as it was for a forwarded remote UI. Ops that only make sense on this Mac (remote access, removing a usage sign-in) are refused for it. `lm web` drops entries whose machine was removed.

**Forwarded remote UI (`--ui remote`, before task 120).** The URL is a local proxy on `127.0.0.1:<port>` that forwards to the remote web UI over SSH. It presents the remote UI with the `Host` and `Origin` it expects, and it only accepts requests whose own `Host` and `Origin` match its port, so the remote UI's same-origin check keeps its meaning. The address that `lm machines connect` prints signs one browser in, once, within two minutes. The proxy passes on only that page's own owner cookie, never this Mac's. The remote UI needs no `FACTORY_PORT` setting. The port stays the same across reconnects.

## What setup does

`check` reports what the remote has. Setup runs only after confirmation (`--setup`, `--yes` or the `machine-setup` op with `confirm: true`):

| Step | What it does |
| --- | --- |
| `install-bun` | Only when Bun is missing or older than 1.2: this Mac's Bun version for the machine's system, copied over SSH (gzip-compressed when the machine has gzip) into `~/.loxomi/bun/bin/bun`. This Mac takes the build from Bun's GitHub release, checks it against the release's `SHASUMS256.txt` and caches it in `~/.loxomi/cache/bun/<version>/<target>`. A Mac remote of the same CPU gets this Mac's own binary. The machine needs no curl, unzip or internet for this step. No sudo. |
| `copy-lm` | `git archive` of this Mac's LM commit, streamed over SSH and unpacked into `~/.loxomi/lm/<commit>`. LM.app's built-in LM sends the same commit's sources from the archive inside the app (`lm-source.tar`), so it needs no Git. |
| `install-deps` | `bun install --frozen-lockfile` there. It first checks that the npm registry answers (`BUN_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY` or registry.npmjs.org, 15 s), and fails with `no_internet` if not. |
| `install-ui-deps` | Only with `--ui remote`: `npm ci` in its `apps/factory-ui`, for the forwarded web UI. |
| `select` | Points `~/.loxomi/lm/current` at that commit and writes the `~/.loxomi/lm/bin/lm` launcher. |

The machine needs SSH, a POSIX shell and `tar`. Linux (glibc or musl) and macOS on x86_64 or arm64 are supported, including x86_64 CPUs without AVX2 (Bun's baseline build). `check` reports `tools`, `diskFreeMb` and `bunTarget`. Its blockers are `unsupported_remote` (another OS or CPU, or no tar), `disk_full` (less than about 600 MB free in the home folder) and, only for `--ui remote`, `prerequisite_missing` (Node.js and npm). A step that fails because the disk filled up reports `disk_full`, and one that fails without internet reports `no_internet`. Both carry `fix: "retry"`.

On a machine whose LM is older than this Mac's commit, a confirmed setup updates it, even while it is connected. `lm machines setup <machine> --yes` and `connect --setup` return once the update has finished, with its check. A remote client's `machine-setup` answers 202 at once, and the machine's state shows `setting-up` until the update is done. The remote web UI moves to the new install: the old install stops it, and if it was forwarded it starts again on the new one, at the same local URL. Agent hosts already running there keep their LM until they are restarted.

After setup, opening a project runs `lm agents start --local-only` on the remote, in that directory, and with `--ui remote` it also runs `lm web start` there. If they already run, LM attaches to them.

## Remote clients (iOS app, hosted web UI)

Remote clients use the same JSON body on two paths:

- **Relay:** `POST <relay>/v1/factory` with `Authorization: Bearer <Google ID token>` and `Origin: <allowed origin>`. The identity must be the owner bound on this Mac. `project` must be a workspace the relay serves (the gateway project).
- **Direct:** `POST <host>/factory` on this Mac's LM host, with `Authorization: Bearer <that host's owner token>`. `project` is any project on this Mac.

Both answer with the same status codes and JSON, and `events` is NDJSON on both.

### Machine operations

| Request | Answer |
| --- | --- |
| `{op:"machines", project, machine?}` | `200 {machines: MachineView[]}`. Each machine carries `state`, `detail`, `lastError`, `setupNeeded`, `check` and `projects` (every LM project on it, with `online` and `status` counts). This Mac is always first, with id `local`. |
| `{op:"machine-connect", project, machine}` | `202 {machine}`. Runs in the background. Poll `machines`. A remote that needs setup ends in state `setup-required` with `check`. |
| `{op:"machine-setup", project, machine, confirm:true}` | `202 {machine}`. The confirmed setup, then the connection. |
| `{op:"machine-disconnect", project, machine, stopRemote?}` | `200 {machine, stoppedRemote}`. With `stopRemote` and no link running, LM connects just long enough to stop what it runs there. `stoppedRemote` is true when something was running and was stopped. |

Errors are `{error, code}` with a `MachineErrorCode`.

### Reaching any project on any machine

Every existing owner op accepts an optional `target: {machine, project}`. `machine` is `local` or a machine id from `machines`, and `project` is a `ProjectView.id`. Everything else in the body and every reply shape stays the same. Without `target`, the request goes to `project` on this Mac as before.

```json
{"op":"send","project":"<gateway id>","target":{"machine":"lab","project":"<id on lab>"},"session":"…","text":"hi"}
```

A remote machine must be connected for its projects to be reachable. An unconnected one answers `409 {code:"not_connected"}`.

On the direct path, `project` may be left out. It then means this host's own project, so `{"op":"machines"}` works as is.

When a request targets a project on an SSH machine whose LM host is not running, the link starts that project's host first, if LM knows the project there (it was opened on that machine, or it is in the remote web app's project list). Its host token is fetched over SSH into this Mac's memory, kept for 30 s, and never written to disk here.

### Relay compatibility

`target` passes through the relay that is deployed now, because the relay only checks `op` and `project`. The four new op names need the relay's op allowlist (`packages/remote/src/policy.ts`). Until the relay runs that version, it answers them with 403 "That action isn't available remotely." The direct path works without any relay change.

To update a deployed relay, build it again with `bun packages/remote/scripts/build-relay.ts`, replace `relay.js` on the relay host and restart the relay ([REMOTE-HOSTING.md](REMOTE-HOSTING.md)). The only relay change is those four names in `OWNER_OPS`. The connector on this Mac comes with LM itself and needs no separate step.

## Credentials for remote agents (LinkHook)

A `LinkHook` runs on this Mac each time a link connects or reconnects, then every `everyMs` (at least 1 s) while connected. It gets the machine record, a `RemoteExec` over the link's ssh master, and a signal that aborts after 120 s. While the link is down, scheduled runs are skipped, and the hook runs again as soon as it is back. `exec(argv, {stdin})` quotes every argument for the remote shell, sends `stdin` verbatim and then closes it, and returns `{code, stdout, stderr}` without throwing on a non-zero exit. A hook that throws or times out is logged and never drops the link.

Hooks register in `linkHooks()` in `packages/cli/src/machines/hooks.ts`. Only short-lived access tokens may be sent this way. Refresh tokens, Claude credential files and setup tokens must never be.

## Test machine (Docker)

Tests use only a throwaway container running sshd, never a real machine.

```sh
scripts/machines-test/sshd.sh up /tmp/lmt        # builds lm-machines-test:1, runs it on 127.0.0.1:2222
export HOME=/tmp/lmt/home                        # an isolated LM home, never your own
export LM_SSH_CONFIG=/tmp/lmt/ssh_config         # Host lm-test, the throwaway key, its own known_hosts
lm machines add lm-test
lm machines connect lm-test /home/lm/projects/demo --setup
scripts/machines-test/sshd.sh down /tmp/lmt      # removes the container and /tmp/lmt
```

`LM_TEST_SSH_PORT` and `LM_TEST_SSH_CONTAINER` choose another port and container name, so several workers can each run their own. `LM_TEST_SSH_KIND=bare` builds `lm-machines-test-bare:1` (`Dockerfile.bare`) instead. It is Debian with only openssh-server, tar and gzip: no Node.js, npm, Bun, curl, unzip or git. It allows password-only login for `lm`, with the password in `DIR/password` (mode 0600, random, or `LM_TEST_SSH_PASSWORD`). `DIR/known_hosts` starts empty, so the first connection meets an unknown host key, and the generated `ssh_config` offers only a key the machine rejects. A key installed into `~/.ssh/authorized_keys` there works. `sshd.sh rekey DIR` gives a running machine new host keys, which is the changed-host-key case. With the bare kind, `LM_TEST_SSH_OFFLINE=1` cuts the machine off from the internet (no DNS, and the npm registry resolves to itself), and `LM_TEST_SSH_DISK_MB=N` makes its home an N MB tmpfs. The image (`scripts/machines-test/Dockerfile`) is Debian with Node.js 22, npm, curl, unzip, tar and git, a user `lm`, key-only login, and an empty project at `/home/lm/projects/demo`. The generated `ssh_config` uses its own key and `known_hosts`, `IdentityAgent none` and `StrictHostKeyChecking yes`, so your own SSH config, keys and agent are never involved. `LM_SSH_CONFIG` exists for tests: it adds `-F <file>` to every ssh call.

### Local relay

`scripts/machines-test/relay.ts` runs a relay and a connector on this Mac with a fake Google verifier, for testing remote clients end to end without the deployed relay.

```sh
(cd /tmp/lmt/gw && HOME=/tmp/lmt/home lm agents start --local-only)   # the isolated gateway host
HOME=/tmp/lmt/home bun scripts/machines-test/relay.ts /tmp/lmt/gw 8790
# prints {"relay":"http://127.0.0.1:8790","origin":"http://127.0.0.1:8791","token":…,"gateway":…}
curl -s http://127.0.0.1:8790/v1/factory -H "origin: http://127.0.0.1:8791" \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"op":"machines","project":"<gateway>"}'
```

It refuses to run with your real `HOME`.
