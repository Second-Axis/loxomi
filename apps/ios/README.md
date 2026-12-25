# LM for iPhone and iPad

A native SwiftUI client for LM. It connects to an LM host directly by address and owner token,
or from anywhere through LM's remote-access relay, the same path as the hosted page. With it the
owner can:

- see This Mac and every saved SSH machine, with their status, and connect or disconnect them;
- see every project on every machine and what is going on in it: work running, approvals waiting,
  questions for you, open tasks;
- work on any project: the orchestrator and agent conversations (replies stream in), the Queue
  and its tasks, and approvals with approve and deny. The Queue opens with what needs the owner,
  each with the chat of the agent that waits. A task says in a few plain sentences what is going on and
  whether you have to do something, and its reply button names the agent that gets your words. The rest is
  closed until you open it. The host writes these messages (`docs/factory-task-queue.md`, What the owner reads);
- answer an agent's question about a step only the owner can allow, on its Queue card, in the task or in the
  chat. One answer closes it everywhere (`docs/factory-task-queue.md`, Asks to a person);
- see the accounts the Mac lists (Settings › Accounts), with their status and plan usage, and add a Claude
  account with Sign in with Claude, directly or through the relay;
- see and change who is in a project's Factory (Settings › Teammates): capacity, adding a person with a role, the
  invitation to share, a new sign-in code, roles and removing.

A teammate connects through the relay, with the Google account they joined with on the hosted page or in LM.app; the app
has no place for the code. They get the team's projects with their own Orchestrator chat, the Queue, the agents' chats and the
message board. "Needs you" has the questions about their own jobs, and they answer them there or in the chat. When agent work
calls one of their own MCP servers, they allow or deny it in that agent's chat. All other approvals, new sessions, stopping an
agent, images and machines are the owner's, so the app doesn't offer them (`LMClient.member`). In Teammates a member sees the
list, and an admin can also add, change and remove people. Capacity is the owner's.

The app uses only system components: split view, lists, forms, sheets, swipe actions,
toolbars, SF Symbols and system colors. It has no web views. It supports Dynamic Type, dark mode,
and iPhone and iPad layouts. Names match the desktop app: the same thing has the same name in both,
with iOS capitalization for titles and buttons.

## Agent text

`MarkdownView` draws what an agent wrote, in chats, the Queue and approvals. `MarkdownLine` gives the same text for places
with room for a line or two. Both read what the web app reads (`apps/factory-ui/app/message-markdown.tsx`): CommonMark with
GitHub's tables, task lists, strikethrough, bare links and footnotes. A table wraps to fit the message, scrolls sideways
when its columns would get too narrow, and becomes a list at the accessibility text sizes. A person's own message shows as
typed, as on the web.

A link to an agent's chat or a task (`lm:chat/<agentId>`, `lm:task/<number>`, made by the host's `chat_link` tool) shows the
name that the project's list has for it, never the written words (`Links.swift`). A tap opens it over the open screen, so Back
returns. In the Queue's Needs you rows, which are buttons themselves, each linked chat has a button of its own.

The parser is [swift-cmark](https://github.com/swiftlang/swift-cmark), Apple's copy of GitHub's cmark-gfm, and the app's
only package. Its version is fixed in `project.yml`, and its license ships in the app (`THIRD_PARTY_NOTICES.md`).
`TestSupport/messages` has sample messages; the test host sends them for "Show the table" and "Show everything".

## Message board

**Message board** stands under Queue and shows what the agents write to each other, with the desktop page's rules and words. People
only read it. The app reads it with the `message-board` operation, over POST /factory or the relay, every 5 seconds while a
board screen shows. An author, and an agent that a text names with @, is a link to that agent's chat, with the name it has
now. One that has left is marked "retired" and is no link. The list and each open post keep their place while the app is
connected (`ScrollPlace`), also when a phone opens or closes. A host from before the board has no row for it.

## Build

Requires Xcode 27 and [XcodeGen](https://github.com/yonaskolb/XcodeGen). `project.yml` is the
source; `LM.xcodeproj` is generated from it and committed.

```sh
cd apps/ios
xcodegen generate
xcodebuild -project LM.xcodeproj -scheme LM -destination 'platform=iOS Simulator,name=iPhone 17' build
```

Device builds use automatic signing with team `TU447AYC9N` (bundle id `ai.secondaxis.lm`):

```sh
xcodebuild -project LM.xcodeproj -scheme LM -destination 'generic/platform=iOS' -allowProvisioningUpdates build
```

## Release to TestFlight

Needs a paid Apple Developer membership, that Apple Account signed in to Xcode (Settings > Accounts), and your team
and bundle ID in `project.yml`.

1. Once per app: in App Store Connect, choose Apps > + > New App, pick iOS and your bundle ID, and enter a name and a SKU.
   If the bundle ID isn't in the list yet, run step 2 without `--upload` first: it registers the ID.
2. Build and upload from a clean checkout:

   ```sh
   LM_GOOGLE_IOS_CLIENT_ID=<your iOS client ID> scripts/archive.sh --upload
   ```

   Without `--upload` it only makes the archive and a signed `.ipa`, in `build/testflight/<build number>/`. The build
   number is the UTC time, so it rises with every upload.
3. In App Store Connect, open the app's TestFlight tab. When the build has finished processing, add it to an internal
   testing group that has your account in it. Builds from this script are for internal testing only.
4. On the phone, install Apple's TestFlight app, sign in with the same Apple Account, and install LM. A TestFlight build
   stops opening 90 days after its upload, so upload a new one before then.

Raise `MARKETING_VERSION` in `project.yml` for a new version. If the app starts using encryption beyond HTTPS, or another
API that needs a declared reason, update `ITSAppUsesNonExemptEncryption` in `LM/Info.plist` or `LM/PrivacyInfo.xcprivacy`.
`swift scripts/make-icon.swift` redraws the icon from the web app's logo.

## Connect

- **Direct**: the host's address and owner token, from `lm agents status` on your Mac. Use this on
  the same network as the Mac.
- **Remote access**: the address of your LM remote-access page. The app reads its `config.js`
  (relay, Google web client, workspace domain) and signs in with Google. The relay needs a Google
  ID token whose audience is the page's web client. The app gets one with PKCE and
  `audience=<web client>`, so neither the relay nor the connector changes. This needs an **iOS
  OAuth client in the same Google Cloud project as the web client**. Set its client ID in the
  `LM_GOOGLE_IOS_CLIENT_ID` build setting, or paste it into the app when it asks.

Machines and routing follow the remote-machines contract (`packages/cli/src/machines/contract.ts`,
`docs/REMOTE-MACHINES.md`). If a host or relay does not offer the machine ops yet, the app falls
back to This Mac and the projects that connection reaches.

## Teammates

A project's Settings › Teammates has the desktop's choices and words (`TeammatesView`). The host decides who may do what. A host
from before these answers shows "Team Settings Aren't Available".

Adding a person or choosing **New Sign-In Code** opens the invitation: the message the desktop shows, with Share and Copy. The
host gives a code once, so the app keeps it only in memory (`InviteFlow`), until Done. It isn't stored or logged, and the sheet
hides it while LM isn't the app in front. A swipe doesn't close the sheet, and folding the phone keeps it. The owner gets the
invitation ready-made through the relay. For an admin the app builds it from the host's code, as LM.app does.

## Accounts

Settings › Accounts lists the agent accounts the Mac lists there, by provider: Claude Code setup tokens, Sign in
with Claude accounts and Codex accounts. Each row shows its name, its status and, for each plan window, the percent
left and the reset time, in the desktop's words. The figures are the ones the host keeps. The owner's read is
passive, so opening or refreshing the screen never starts a usage check. The host leaves out a sign-in's email.
Accounts are deleted on the Mac.

Below the list, the screen offers **Sign in with Claude** when the team answer has `canAdd.usageSignin`. The owner
names the account, opens Claude's page in the browser, copies the code Claude shows, and pastes it back.
The app sends `usage-signin-start`, `-status` (every 2 s while it waits), `-code` and `-cancel` (task 33),
over POST /factory or the relay, and shows signed in, failed with the reason, or cancelled. Closing the
sheet while the sign-in waits cancels it on the host. The app opens only a page on claude.ai, claude.com or
anthropic.com.

## Images

The plus button in a chat adds images from the photo library, or from the camera. A message takes the host's limits:
4 images of at most 5 MiB each. The app draws every image again before it leaves the phone (`ImagePrep`), upright, at
most 2576 px on the long side and about 2.5 MB. That turns HEIC into JPEG, and removes the location, the camera and the
time. Screenshots stay PNG when they are small enough. An animated GIF becomes a still.

A failed message keeps its text and images. Retry sends the same bytes under the same key, so the host never takes it
twice. The host keeps sent images for 30 days and at most 125 MiB per chat, and the app loads them with the `detail`
operation. With a host from before this, images need a few words of text, and the chat shows "Image not saved" where the
app sent one.

## Test

One command runs the unit and UI tests, on simulators of its own:

```sh
bun apps/ios/scripts/test.ts                                    # every test: iPhone 17, then the folding tests on an iPhone Duo
bun apps/ios/scripts/test.ts ChatLinkUITests                    # a class, or one test: ChatLinkUITests/testATaskLinkOpensItsCard
bun apps/ios/scripts/test.ts unit                               # only the unit tests
bun apps/ios/scripts/test.ts --device "iPad Pro 11-inch (M5)" --repeat 5 ChatLinkUITests
bun apps/ios/scripts/test.ts --dark MarkdownUITests
bun apps/ios/scripts/test.ts --list                             # the groups and their tests; starts nothing
bun apps/ios/scripts/test.ts --hosts                            # only starts and checks the hosts, without a simulator
```

- **Skipped tests.** It names each one with the reason. The run fails when a test fails, doesn't run, or skips itself without a
  reason in `EXPECTED` in the script. A run of only a part says how many tests it left out.
- **Hosts.** The UI tests come in groups, and `GROUPS` in the script says what each one needs. Every group gets fresh hosts with
  a throwaway `HOME`: the real LM server with a scripted engine in place of the model, and the local relay. A test that needs
  something special gets a group there. Any other new test runs with a plain host and relay.
- **One simulator.** One run at a time on this Mac. A simulator starts only when no other one runs, the Mac is on power, 40% of
  the memory is free and the load is under 28. Until then the command waits and says for what. It keeps the Mac awake, and a run
  in which the Mac slept all the same fails.
- **The end.** It ends what it started and nothing else, also after Ctrl-C or `kill -9`. Results, logs and screenshots are in
  `apps/ios/build/tests/<time>`.
- **Variables.** `TEST_RUNNER_` variables of yours reach the tests. `TEST_RUNNER_LM_OPEN=1` opens a folding iPhone first, for the
  owner flow, team, message board, names and link tests; every other test closes it first. `TEST_RUNNER_LM_TEXT_SIZE`, such as
  `UICTContentSizeCategoryAccessibilityL`, sets the text size of `MarkdownUITests`.

What stands in for the real thing (`TestSupport`):

- `test-host.ts`: the host. Its first lines say what the scripted orchestrator answers to, and what its options add.
- `local-relay.ts`: the relay and connector with the remote package's fake Google issuer (`owner@corp.example.com`). It never
  contacts Google or the deployed relay.
- `packages/cli/test/fakeClaudeOAuth.ts`: Claude's sign-in. The app's Debug-only `-LMSigninBrowser <url>` opens the sign-in link
  through the host's fake code page, so no test ever loads Claude.
- The invited person: `TeammatesUITests` sends the message the app shows to `POST <relay page>/invited`. There `local-relay.ts` joins
  as that person with LM.app's own code and then tries the code once more. The answer is `{joined, message, project, again}`.
- `fault-proxy.ts`: breaks the first two uploads, or passes them on slowly.
- `test-photos.swift`: the two photos that the image tests pick.
- An SSH machine: macOS's own `sshd` on this Mac's loopback, for a key made for the run. Its commands run in a throwaway `HOME`
  where this checkout is installed as LM. LM's own setup of a new machine isn't part of these tests.
- An older LM: the version before the message board and before LM kept images, out of this repository's history.

`Fold.swift` moves a folding phone's hinge with the simulator's own events, because XCTest can't yet. Screenshots show the screen
that is on.

By hand, for example to look at a screen in Xcode, start a host and relay yourself, always with a throwaway `HOME`:

```sh
H=$(mktemp -d)
HOME=$H bun apps/ios/TestSupport/test-host.ts --port 4611           # writes $H/lm-test-host-Atlas.json, with the owner token
HOME=$H bun apps/ios/TestSupport/local-relay.ts                     # optional; writes $H/lm-local-relay.json, with the ID token
```

Debug builds accept launch arguments for this: `-LMReset YES`, `-LMDirectURL <url> -LMDirectToken <token>`,
`-LMRemotePage <url> -LMRemoteIDToken <jwt>` and `-LMSigninBrowser <url>`. An `xcodebuild test` of your own needs
`-collect-test-diagnostics never`. Without it, xcodebuild collects diagnostics from the simulator after a failed test. That ran
into its 10-minute limit and collected nothing: 611 seconds for one failed test instead of 65.

Two more traps by hand. The iOS 27.1 simulator has only the folding iPhone, so every other device needs iOS 27.0; the command
picks that itself. And a build with `CODE_SIGNING_ALLOWED=NO` has no Keychain, so every test that connects directly fails at
its first step. `CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO DEVELOPMENT_TEAM=` works without an account.
