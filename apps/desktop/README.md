# LM for macOS

LM.app is LM's desktop app. It shows the full LM web app (conversation, Queue board, approvals,
settings) in native windows, with a macOS menu bar, Dock icon, recent projects and a Machines area
for This Mac and your SSH machines. A release build has LM and Bun inside, so a Mac without Terminal
tools can run it.

## Build

```sh
cd apps/desktop
npm ci                               # once: Electron, the packager, Playwright (pinned in package-lock.json)
bun scripts/build.ts --package       # builds the web app from this checkout's HEAD, then LM.app and the .dmg
bun scripts/build.ts --release       # the same for other people's Macs: it runs the LM inside the app
```

| | Hosts run | For |
| --- | --- | --- |
| `--package` | the checkout it was built from: the main checkout, not the worktree that ran the build | working on LM |
| `--release` | the LM and Bun inside the app | the releases page |

Both have LM built in, and Settings › LM checkout switches between it and a checkout. Uncommitted
changes are never in a build. The first build downloads Bun once and checks its SHA-256
(`scripts/bundle-lm.ts`).

The build writes:

- `apps/desktop/out/LM-darwin-arm64/LM.app`: double-click it, or `open apps/desktop/out/LM-darwin-arm64/LM.app`.
- `apps/desktop/out/LM-0.2.1-arm64.dmg`: open it and drag LM to Applications if you want it there.

The app is signed ad hoc. It has no Developer ID signature and is not notarized. It opens normally on
the Mac that built it. macOS blocks a downloaded copy the first time: open it once, then click Open
Anyway in System Settings › Privacy & Security ([the first open](../../README.md#the-first-open)).

The app needs macOS 13 or later, as Electron 45 and Bun 1.3 do.

## Using it

- **Open Project… (⌘O)** or **Open Folder…** opens a folder. LM starts that project's host, or
  attaches to the one already running, and opens the web app in a window titled with the project.
  Dropping a folder on the Dock icon does the same.
- **File › Open Recent** and the Home window's **Projects** list show your recent projects (20 at
  most), with their status, Open, Show in Finder, Stop Agents and Remove. The web app's own workspace
  picker switches a window between projects, and the window title follows. A window lists the
  projects that existed when it loaded; **View › Reload (⌘R)** refreshes the list.
- **Join a Team…** (first screen, project list, File menu) joins a project that runs on someone else's
  Mac. Paste the message or code that its owner sent, sign in with Google in your browser, and the
  project opens in a window like your own: your Orchestrator chat, the agents, Queue, message board
  and your Settings. It is marked "Team project on <owner>'s Mac" and runs there. LM starts no host,
  agents or Queue for it on this Mac. **Leave…** in the list ends it. Opening a folder that is a copy
  of the team's project opens the team's project. See
  [Joining from LM.app](../../docs/factory-team.md#joining-from-lmapp).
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
    key, jump host), **Disconnect** and **Remove…** (optionally stopping LM's agents and web app there).
  - **SSH Keys…** lists this Mac's keys with their fingerprints, shows each public key with a Copy
    button, and creates LM's own key after you agree.
  - A computer whose host key changed is never connected to on its own. LM shows the saved and the
    new fingerprint with a warning, and replaces the saved key (after backing up known_hosts) only
    when you choose **Replace the Saved Key**.

  All SSH work goes through `lm machines … --json` (docs/REMOTE-MACHINES.md). The app has no SSH
  code of its own.
- **Missing tools.** With the built-in LM, Home shows Claude Code, Codex and Git when they aren't on
  this Mac, each with an **Install** button. LM runs nothing until you click. Claude Code and Codex:
  LM downloads the vendor's own installer script over HTTPS and runs it. Both install into
  `~/.local/bin`. Git: LM opens Apple's installer for the Command Line Tools. A failed install shows
  the installer's last line, **Show Log** and **Try Again**. A folder you open before Claude Code or
  Codex is there waits and opens once one is installed, or at once with **Open It Without One**.
- **Settings (⌘,)** shows which LM the hosts run, the tools, the web app's address and a Restart
  button, what quitting does, and the app data folder. Under **LM checkout**, choose a checkout to run
  its code, or **Use the Built-in LM** to go back. Going back moves that checkout's idle hosts over.
- Links that leave the web app open in your default browser. That includes the web app's
  Settings › Accounts › Sign in with Claude: for a project on This Mac, Claude returns to this Mac
  when you finish. For a project on an SSH machine, the web app offers Claude's code page instead,
  and you paste the code.

## What quitting does

Quitting LM closes its windows, stops the app's own web server and ends its SSH connections. LM
hosts keep running on this Mac and on your machines, so agents keep working. Opening the app again
attaches to them. **Stop Agents** in Projects stops a project's host. To stop LM on a machine, use
Remove… with "Also stop LM's agents and web app there" ticked.

LM says this once, in a message with Quit and Cancel, the first time you quit with ⌘Q or the menu while
an agent works (`src/quit.ts`). Quit in the Dock, an update, a logout and a restart of the Mac all send
macOS's own quit. LM can't tell them apart, so none of them gets the message. Without an answer LM quits
after 45 seconds, and says it again the next time.

## Updating

Replace LM.app and open it. The new version unpacks its own LM, moves idle hosts to it and removes the
old one when nothing uses it. A host with work in progress keeps running the previous LM, and Projects
offers **Restart Agents**. Agents, tasks, conversations and accounts are in `~/.loxomi` and don't change.
An install that used a checkout keeps it, whether it was chosen in Settings or came from the build.

## How it works

- Electron 45 shell (`src/main.ts`). The web app is apps/factory-ui, built as a Next.js standalone
  server and run by the app's own Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`) on
  `127.0.0.1:3430`, or the next free port. It is never 3410, so it can't collide with `lm web`. The
  web app reads its project list from a file the app writes (`LM_PROJECTS_FILE`). Its bridge accepts
  only the app's own address (`FACTORY_PORT`), and only requests with an owner key
  (apps/factory-ui/README.md). The app gives each project window its key through a one-time code.
- The built-in LM is `Contents/Resources/lm`: this commit's sources without tests, its production npm
  packages, and Bun as its makers signed it. On the first open the app copies it to
  `~/Library/Application Support/LM/runtime/<id>` and hosts run from there (`src/builtin.ts`). They keep
  running when the disk image is ejected or the app is replaced. The copy leaves the download mark
  (`com.apple.quarantine`) behind, so macOS asks once, for LM.app, and not again for Bun.
- Claude Code and Codex are not in the app. Claude Code and its Agent SDK may not be redistributed.
  Codex may, but its own installer keeps it current.
- The build stops if a package's license doesn't allow shipping a copy. The notices are
  `THIRD_PARTY_NOTICES.txt` and `LICENSES.bun.txt` in the app's Resources.
- Hosts are started and stopped through `<LM folder>/loxomi agents start|status|stop`, run in the
  project folder. Their state is in `~/.loxomi`, exactly as from the command line.
- Remote projects: `loxomi machines connect <machine> <path> --json --interactive --ui none` runs
  for each open window. ssh's questions arrive as `prompt` events and the app writes the answers to
  that process's stdin; a secret is never in argv, a file, a log or the Home window's state. When the
  project is ready, the app lists it in its web app's project file as
  `"<project> — <computer>": { "machine": id, "path": remote path }` and opens a window on its own web
  app (`?project=<remoteProjectId>`); the web app reaches the remote host through that connection's
  SSH link, so the remote runs no web UI. Closing the window ends the process and removes the entry.
  The remote LM keeps running.
- **Teams.** The app's web server does the joining and every request to the team's relay
  (`apps/factory-ui/lib/team`), and gets the folder for it in `LM_TEAMS_DIR`. The app itself only reads
  and watches that folder (`src/teams.ts`): for the project list and window titles, to come forward when
  Google sends you back, and to close the window of a team you left. The Google sign-in is in your
  Keychain, never in a file or a page.
- Windows are sandboxed, use context isolation and may navigate only within their own origin.
  Other links open in your browser. Only the Home window may call the app (`src/preload.ts`).
- App data is in `~/Library/Application Support/LM`: `projects.json` (recent projects),
  `web-projects.json` (the web app's list), `teams` (one file per team you joined), `settings.json`, `window.json`, `web.log`, `runtime` (the
  unpacked LM) and the tool installers' logs.

### Why Electron

The web app's bridge needs a Node server, and Electron already ships one. Chromium is the engine
the web app is built and tested for, and Playwright can drive the packaged app end to end. Tauri
would add a Rust toolchain to the build, and Claude's and Codex's desktop apps are Electron too.

## Tests

```sh
bun test test/unit                         # projects, hosts, windows/menu, machines (fake CLI)
npm run e2e                                # packaged app on This Mac: open, conversation, board,
                                           # approvals, settings, switching, quit, relaunch, Stop Agents
LM_E2E_SSH_DIR=DIR LM_E2E_SSH_PORT=2251 LM_E2E_SSH_CONTAINER=lm-desktop-bare \
  npm run e2e:machines                     # packaged app, guided SSH flow on the bare Docker machine
npm run e2e:team                           # after a --release build: a new HOME joins a project of another HOME through
                                           # a relay on this Mac, with stand-ins for Google, the Keychain and the models
npm run e2e:team-google                    # a short run of the same with the stand-in for Google. Run it before the next one
LM_REAL_GOOGLE=FILE npm run e2e:team-google # with Google itself, for a person who signs in in their own browser
                                           # (-- open; without it, it stops before Google)
bun test/person/person.ts start new owner  # lets an agent use LM like a person: docs/TESTING.md
npm run e2e:approvals                      # packaged app approving a real approval request
npm run e2e:chat-report                    # packaged app showing the Orchestrator's report on a finished job, and nothing else of that turn
npm run e2e:builtin -- fresh               # after a --release build: the mounted .dmg with a new HOME, no tools
                                           # and no checkout, to an agent's reply (stub installers and account)
npm run e2e:builtin -- override            # installs that use a checkout keep it
LM_E2E_OLDER_DMG=FILE npm run e2e:builtin -- update     # an older release build, then this one over it
LM_E2E_010_DMG=FILE npm run e2e:builtin -- from010      # the 0.1.0 release, then this one, then the built-in LM
npm run e2e:builtin -- remote              # remote access through a relay on this Mac, with the built-in LM
```

The end-to-end checks use a scratch HOME, their own web port (3491 to 3493, 3501, 3521, 3541, 3561, 3581, 3601 and 3611) and host ports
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
`--local-only` is accepted), `LM_DESKTOP_USER_DATA`, `LM_DESKTOP_DEVTOOLS=1`, `LM_DESKTOP_TEST=1`. In test
mode only: `LM_DESKTOP_TOOL_PATH` (where tools are looked for) and `LM_DESKTOP_INSTALLERS` (a folder of
stand-in installer scripts), and `LM_TEAMS_GOOGLE` (a stand-in for Google on 127.0.0.1) and
`LM_TEAMS_SECURITY` (a stand-in for macOS's `security` command, so that no test asks for a keychain on the screen).

## Limits

- Joining a team needs an owner whose Remote access has a Google client for LM.app
  ([how](../../docs/REMOTE-HOSTING.md#joining-from-lmapp)).
- Not notarized and signed ad hoc, so macOS asks before it opens a downloaded copy the first time.
- Apple silicon (arm64) build only.
- A Codex account connected in Settings › Accounts belongs to that project. `codex login` accounts work in
  every project.
