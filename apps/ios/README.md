# LM for iPhone and iPad

A native SwiftUI client for LM. It connects to an LM host directly by address and owner token,
or from anywhere through LM's remote-access relay, the same path as the hosted page. With it the
owner can:

- see This Mac and every saved SSH machine, with their status, and connect or disconnect them;
- see every project on every machine and what is going on in it: work running, approvals waiting,
  questions for you, open tasks;
- work on any project: the orchestrator and agent conversations (replies stream in), the Queue
  and task details, and approvals with approve and deny;
- add a Claude account with Sign in with Claude (Settings › Accounts), directly or through the relay.

The app uses only system components: split view, lists, forms, sheets, swipe actions,
toolbars, SF Symbols and system colors. It has no web views. It supports Dynamic Type, dark mode,
and iPhone and iPad layouts. Names match the desktop app: the same thing has the same name in both,
with iOS capitalization for titles and buttons.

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

## Sign in with Claude

Settings › Accounts offers **Sign in with Claude** when the team answer has `canAdd.usageSignin`. The owner
names the account, opens Claude's page in the browser, copies the code Claude shows, and pastes it back.
The app sends `usage-signin-start`, `-status` (every 2 s while it waits), `-code` and `-cancel` (task 33),
over POST /factory or the relay, and shows signed in, failed with the reason, or cancelled. Closing the
sheet while the sign-in waits cancels it on the host. The app opens only a page on claude.ai, claude.com or
anthropic.com. LM on the Mac lists and removes the sign-ins.

## Test

Unit tests cover decoding, the timeline, the Queue, approvals, routing, sign-in URLs, the composer, and
Sign in with Claude's state machine and code rule:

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

The sign-in UI tests (`SigninUITests`) also need `TEST_RUNNER_LM_SIGNIN_PAGE=<signinPage from the json>`. The
test host runs LM's own Claude sign-in against a fake OAuth endpoint (`packages/cli/test/fakeClaudeOAuth.ts`),
and the app's Debug-only `-LMSigninBrowser <url>` opens the sign-in link through the host's fake code page, so
no test ever loads Claude. Each run signs in under fixed names, so give each run a fresh test host.

The local relay uses the remote package's fake Google issuer (`owner@corp.example.com`) and never
contacts Google or the deployed relay. Debug builds also accept launch arguments for manual checks:
`-LMReset YES`, `-LMDirectURL <url> -LMDirectToken <token>`, and
`-LMRemotePage <url> -LMRemoteIDToken <jwt>`, and `-LMSigninBrowser <url>`.
