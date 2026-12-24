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
  chat. One answer closes it everywhere (`docs/factory-task-queue.md`, Asks to the owner);
- see the accounts the Mac lists (Settings › Accounts), with their status and plan usage, and add a Claude
  account with Sign in with Claude, directly or through the relay.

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

## Accounts

Settings › Accounts lists the agent accounts the Mac lists there, by provider: Claude Code setup tokens, Sign in
with Claude accounts and Codex accounts. Each row shows its name, its status and, for each plan window, the percent
left and the reset time, in the desktop's words. The figures are the ones the host keeps. The app's team read is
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

Unit tests cover decoding, the timeline, the Queue, approvals, routing, account rows and usage wording,
sign-in URLs, the composer, images, each piece of Markdown, and Sign in with Claude's state machine and code rule:

```sh
xcodebuild test -project LM.xcodeproj -scheme LM -destination 'platform=iOS Simulator,name=iPhone 17'
```

The UI tests run the whole owner flow against an isolated test host. That host runs the real LM
server, but a scripted engine stands in for the model, so no provider is contacted. Always give it
a throwaway `HOME`:

```sh
H=$(mktemp -d)
HOME=$H bun apps/ios/TestSupport/test-host.ts --port 4611           # writes $H/lm-test-host-Atlas.json
HOME=$H bun apps/ios/TestSupport/local-relay.ts                     # optional: local relay + connector, writes $H/lm-local-relay.json

TEST_RUNNER_LM_HOST_URL=http://127.0.0.1:4611 TEST_RUNNER_LM_HOST_TOKEN=<token from the json> \
TEST_RUNNER_LM_RELAY_PAGE=http://127.0.0.1:4700/ TEST_RUNNER_LM_RELAY_TOKEN=<idToken from the json> \
TEST_RUNNER_LM_SHOTS=/tmp/lm-shots \
xcodebuild test -project LM.xcodeproj -scheme LMUITests -destination 'platform=iOS Simulator,name=iPhone 17'
```

`testATaskSaysWhatTheOwnerHasToDo` opens a task of each kind and follows a reply to its answer. Start the test host with
`--tickets` and set `TEST_RUNNER_LM_TICKETS=1`. For dark mode run `xcrun simctl ui <simulator> appearance dark` first.
`MarkdownUITests` checks what agents write in the chat, the Queue and approvals.
`ChatLinkUITests` checks links to chats and tasks. Start the test host with `--workers 14` and send its orchestrator "Hand out
the jobs" once. The tests also need `TEST_RUNNER_LM_CHAT_NAME`, `TEST_RUNNER_LM_CHAT_ID` and `TEST_RUNNER_LM_TASK`: the name and
the agentId of the worker on "Plan the launch event", and the number of that task. `TEST_RUNNER_LM_NEEDS_LINK=1` says that a task
needs the owner with a note that links that chat. `WorkerNamesUITests` checks workers' names on the same host.
`MessageBoardUITests` checks the message board on the same host, after "Fill the board" as well. `TEST_RUNNER_LM_THROUGH_RELAY=1`
runs it through the local relay. `TEST_RUNNER_LM_OLD_HOST_URL` and `TEST_RUNNER_LM_OLD_HOST_TOKEN` point to a test host from
before the board, such as the one of commit 0281398.
The accounts UI tests (`AccountsUITests`) read the test host's stub accounts. The sign-in UI tests (`SigninUITests`) also need `TEST_RUNNER_LM_SIGNIN_PAGE=<signinPage from the json>`. The
test host runs LM's own Claude sign-in against a fake OAuth endpoint (`packages/cli/test/fakeClaudeOAuth.ts`),
and the app's Debug-only `-LMSigninBrowser <url>` opens the sign-in link through the host's fake code page, so
no test ever loads Claude. Each run signs in under fixed names, so give each run a fresh test host.

The image UI tests (`ImagesUITests`) pick two photos in the system's photo picker, so put them in the simulator's
library first. The test host writes the images its agent gets to `$H/agent-images`:

```sh
swift apps/ios/TestSupport/test-photos.swift <folder>
xcrun simctl addmedia <simulator> <folder>/photo.heic <folder>/screenshot.png
```

- `TEST_RUNNER_LM_FAULT_URL`: the address of `TestSupport/fault-proxy.ts`, which breaks the first two uploads.
- `TEST_RUNNER_LM_OLD_HOST=1`: the host is from before LM kept images.
- `TEST_RUNNER_LM_DESKTOP_TEXT`: the text of a message with an image that you sent from LM's page.
- `local-relay.ts --relay-from <checkout>` runs the relay of another version of LM.

The local relay uses the remote package's fake Google issuer (`owner@corp.example.com`) and never
contacts Google or the deployed relay. Debug builds also accept launch arguments for manual checks:
`-LMReset YES`, `-LMDirectURL <url> -LMDirectToken <token>`, and
`-LMRemotePage <url> -LMRemoteIDToken <jwt>`, and `-LMSigninBrowser <url>`.
