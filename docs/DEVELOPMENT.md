# Development

This page is for people working on LM itself. Install LM as the [root README](../README.md#install-the-command-line) describes first. You need Bun, Node.js with npm, and Git, on a macOS host.

## Test suites

| Suite | Directory | Install | Check |
| --- | --- | --- | --- |
| Harness packages (`packages/*`) | repository root | `bun install --frozen-lockfile` | `bun run typecheck`, then `bun run test`, which runs `bun test packages` |
| Web app | `apps/factory-ui` | `npm ci --workspaces=false` | `npm run typecheck`, `npm test`, `npm run build` |
| Desktop app | `apps/desktop` | `npm ci` | `npm run typecheck`, then `npm test` for the unit tests. The packaged-app checks are in [the desktop README](../apps/desktop/README.md#tests). |
| npm package | repository root | as for the web app | `bun test apps/npm/test`, `bunx tsc --noEmit -p apps/npm`, then `bun apps/npm/build.ts --test-update <higher version>` and `bun apps/npm/test/e2e.ts <package> <higher package>`, which installs the package in a new home and uses it |
| iOS app | `apps/ios` | Xcode | `bun apps/ios/scripts/test.ts` ([the iOS README](../apps/ios/README.md#test)) |

Run the web app's install before the root suite. Some root tests depend on it, as the next section explains.

## Prerequisites some tests need

**Hosted page suites.** The `packages/remote/test/hosted-*.test.ts` suites build the real hosted bundle from the web app's source, so they need the web app's dependencies. Run `npm ci --workspaces=false` in `apps/factory-ui` first; the root README's install step already does this. Without a real `apps/factory-ui/node_modules` directory (a symlink doesn't count), these suites print `SKIP hosted …` and the root run still passes. Check the output for those lines before you count the run as complete.

**Hosted build test.** `packages/remote/test/build.test.ts` runs the build script with Node. It uses `node` from your PATH, or else `/opt/homebrew/bin/node`, `/usr/local/bin/node` or `/usr/bin/node`, and fails if it finds none. Its full-UI cases also read `packages/remote/.test-ui-root`, a git-ignored file that holds the absolute path of a factory UI source tree with its dependencies installed. A fresh clone has no such file, so those cases skip and only the fail-closed case runs. To run them against this checkout's web app:

```sh
echo "$PWD/apps/factory-ui" > packages/remote/.test-ui-root
bun test packages/remote/test/build.test.ts
```

The hosted page suites read `.test-ui-root` too, so they also build from the tree it names.

**Test folders.** Each test run gets one temporary folder, `lmt-` and six characters in your temporary directory, and deletes it when the run ends, also after a failure, Ctrl-C or a kill. [scripts/test-tmp.ts](../scripts/test-tmp.ts) does this. The `bunfig.toml` of the repository root and of every package loads it, so a new package with tests needs one too. It covers what the tests and the programs they start make in `os.tmpdir()`, not paths under `/tmp` that a test writes out itself. The `packages/remote` tests also write to `packages/remote/.test-tmp` and delete that folder the same way. Set `KEEP_TEST_TMP=1` to keep both; the run prints their paths.

## Fixed ports

| Port | Used by | Notes |
| --- | --- | --- |
| 3410 | `lm web`, and the web app's `npm run dev` and `npm start` | Always this port. Only one of them can run at a time, so run `lm web stop` before you start a dev server. `lm web open` signs your browser in to either one. |
| 3430 | The desktop app's built-in web server | The default. The app takes the next free port when 3430 is busy, and it never uses 3410. |
| 7455 | The legacy integration gateway: `lm gateway` and `lm org serve` | The default. Change it with `--port` for `lm gateway` or `--gateway-port` for `lm org serve`. |
