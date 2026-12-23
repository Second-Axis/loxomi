# LM for macOS

LM.app is LM's desktop app. It shows the full LM web app (conversation, Queue board, approvals,
settings) in native windows, with a macOS menu bar, Dock icon, recent projects and a Machines area
for This Mac and your SSH machines.

## Install and open

```sh
cd apps/desktop
npm ci                               # once: Electron, the packager, Playwright (pinned in package-lock.json)
bun scripts/build.ts --package       # builds the web app from this checkout's HEAD, then LM.app and the .dmg
```

The build writes:

- `apps/desktop/out/LM-darwin-arm64/LM.app`: double-click it, or `open apps/desktop/out/LM-darwin-arm64/LM.app`.
- `apps/desktop/out/LM-0.1.0-arm64.dmg`: open it and drag LM to Applications if you want it there.

The app is signed ad hoc. It has no Developer ID signature and is not notarized. It opens normally on
the Mac that built it. macOS blocks a downloaded copy the first time: open it once, then click Open
Anyway in System Settings › Privacy & Security ([the first open](../../README.md#the-first-open)).

The app runs LM from the checkout it was built from: the main checkout, not the worktree that ran
the build. It uses that checkout's `loxomi` launcher and Bun. To use another checkout, or to choose
one for a downloaded app, go to Settings › LM checkout › Change…

## Using it

- **Open Project… (⌘O)** or **Open Folder…** opens a folder. LM starts that project's host, or
  attaches to the one already running, and opens the web app in a window titled with the project.
  Dropping a folder on the Dock icon does the same.
- **File › Open Recent** and the Home window's **Projects** list show your recent projects (20 at
  most), with host status, Open, Show in Finder, Stop Host and Remove. The web app's own workspace
  picker switches a window between projects, and the window title follows. A window lists the
  projects that existed when it loaded; **View › Reload (⌘R)** refreshes the list.
- **Machines (⌘2)** shows This Mac and your SSH computers. Everything about a computer happens in
  the app; you never need Terminal:
  - **Add Computer…** lists the hosts in your `~/.ssh/config` to pick from. **New computer** takes a
    host name or IP, user, port, an optional key file (Choose…) and an optional jump host (a saved
    computer or a config host). LM saves it in its own list; tick **Also add to ~/.ssh/config** to
    have LM append a Host entry too (it backs the file up and never changes existing entries).
  - **Connect…** asks for a folder there and runs one guided flow: connect, check, set up, start,
    open. A computer LM hasn't seen shows its key's type and SHA256 fingerprint and asks you to
    Trust it. A password, key passphrase or code is asked in the sheet and goes only to that ssh
    connection; LM never saves it. A computer without LM shows the setup steps, and runs them only
    after you confirm, in the same connection (so the password is asked once). The project then
    opens in a window titled "project — computer". After a password login LM offers **Set up key
    login**: pick one of your keys, or let LM create `~/.ssh/lm_ed25519`, and later connections need
    no password.
  - Click a computer for its page: status, the last problem with its fix button (Retry, Trust Key…,
    Set Up Key Login…, Install LM…, Update LM…, Edit…), how it is reached, **Test Connection**,
    **Update LM on This Computer…** when it runs an older LM, its projects, **Edit…** (name, address,
    key, jump host), **Disconnect** and **Remove…** (optionally stopping LM's hosts and web app there).
  - **SSH Keys…** lists this Mac's keys with their fingerprints, shows each public key with a Copy
    button, and creates LM's own key after you agree.
  - A computer whose host key changed is never connected to on its own. LM shows the saved and the
    new fingerprint with a warning, and replaces the saved key (after backing up known_hosts) only
    when you choose **Replace the Saved Key**.

  All SSH work goes through `lm machines … --json` (docs/REMOTE-MACHINES.md). The app has no SSH
  code of its own.
- **Settings (⌘,)** shows the LM checkout, the web app's address and a Restart button, what
  quitting does, and the app data folder.
- Links that leave the web app open in your default browser. That includes the web app's
  Settings › Accounts › Sign in with Claude: for a project on This Mac, Claude returns to this Mac
  when you finish. For a project on an SSH machine, the web app offers Claude's code page instead,
  and you paste the code.

## What quitting does

Quitting LM closes its windows, stops the app's own web server and ends its SSH connections. LM
hosts keep running on this Mac and on your machines, so scheduled agents keep working. Opening the
app again attaches to them. To stop a host, use Stop Host in Projects. To stop LM on a machine,
use Remove… with "Also stop LM's hosts and web app there" ticked.

## How it works

- Electron 45 shell (`src/main.ts`). The web app is apps/factory-ui, built as a Next.js standalone
  server and run by the app's own Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`) on
  `127.0.0.1:3430`, or the next free port. It is never 3410, so it can't collide with `lm web`. The
  web app reads its project list from a file the app writes (`LM_PROJECTS_FILE`). Its bridge accepts
  only the app's own address (`FACTORY_PORT`).
- Hosts are started and stopped through `<checkout>/loxomi agents start|status|stop`, run in the
  project folder. Their state is in `~/.loxomi`, exactly as from the command line.
- Remote projects: `loxomi machines connect <machine> <path> --json --interactive --ui none` runs
  for each open window. ssh's questions arrive as `prompt` events and the app writes the answers to
  that process's stdin; a secret is never in argv, a file, a log or the Home window's state. When the
  project is ready, the app lists it in its web app's project file as
  `"<project> — <computer>": { "machine": id, "path": remote path }` and opens a window on its own web
  app (`?project=<remoteProjectId>`); the web app reaches the remote host through that connection's
  SSH link, so the remote runs no web UI. Closing the window ends the process and removes the entry.
  The remote LM keeps running.
- Windows are sandboxed, use context isolation and may navigate only within their own origin.
  Other links open in your browser. Only the Home window may call the app (`src/preload.ts`).
- App data is in `~/Library/Application Support/LM`: `projects.json` (recent projects),
  `web-projects.json` (the web app's list), `settings.json`, `window.json` and `web.log`.

### Why Electron

The web app's bridge needs a Node server, and Electron already ships one. Chromium is the engine
the web app is built and tested for, and Playwright can drive the packaged app end to end. Tauri
would add a Rust toolchain to the build, and Claude's and Codex's desktop apps are Electron too.

## Tests

```sh
bun test test/unit                         # projects, hosts, windows/menu, machines (fake CLI)
npm run e2e                                # packaged app on This Mac: open, conversation, board,
                                           # approvals, settings, switching, quit, relaunch, Stop Host
LM_E2E_SSH_DIR=DIR LM_E2E_SSH_PORT=2251 LM_E2E_SSH_CONTAINER=lm-desktop-bare \
  npm run e2e:machines                     # packaged app, guided SSH flow on the bare Docker machine
npm run e2e:approvals                      # packaged app approving a real approval request
```

The end-to-end checks use a scratch HOME, their own web port (3491, 3492 and 3493) and host ports
that they check are free. The approvals check has no model account either, so it opens a project
served by the iOS app's scripted test host (`apps/ios/TestSupport/test-host.ts`, port 4691): real
LM server, queue and approvals, with a fake model whose frontend-lead asks before it publishes. In test mode (`LM_DESKTOP_TEST=1`) windows stay hidden and only
folders inside the test HOME can be opened, so a check never touches your projects or hosts. For
the machines check, start the throwaway "bare" sshd first (no Node.js, npm or Bun; password-only
login; unknown host key) and stop it afterwards. The check also gives it new host keys
(`sshd.sh rekey`) to exercise a changed host key, and greps the scratch HOME and the app's logs for
the machine's password:

```sh
export LM_TEST_SSH_KIND=bare LM_TEST_SSH_PORT=2251 LM_TEST_SSH_CONTAINER=lm-desktop-bare
scripts/machines-test/sshd.sh up DIR
scripts/machines-test/sshd.sh down DIR
```

Environment knobs, for tests and development: `LM_DESKTOP_LM_ROOT` (LM checkout),
`LM_DESKTOP_PORT` (web app port), `LM_DESKTOP_HOST_ARGS` (extra `agents start` flags; only
`--local-only` is accepted), `LM_DESKTOP_USER_DATA`, `LM_DESKTOP_DEVTOOLS=1`, `LM_DESKTOP_TEST=1`.

## Limits

- Not notarized and signed ad hoc, so macOS asks before it opens a downloaded copy the first time.
- Apple silicon (arm64) build only.
