#!/bin/bash
# Double-click in Finder to run this checkout's local Software Factory UI.
set -u
umask 077
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export NEXT_TELEMETRY_DISABLED=1

fail() {
  printf '\nSoftware Factory: %s\n' "$1" >&2
  if [[ -t 0 ]]; then read -r -p "Press Return to close. " _; fi
  exit 1
}

cd -P -- "$(dirname "$0")" || fail "Cannot open the app folder."
command -v node >/dev/null && command -v npm >/dev/null ||
  fail "Install Node.js 22 LTS with npm, or run this file from a Terminal with Node on PATH."

check_app() {
  node -e '
    const fs = require("node:fs");
    const pkg = require("./package.json");
    if (pkg.name !== "loxomi-factory-ui" ||
        pkg.scripts.dev !== "next dev --hostname 127.0.0.1 --port 3410") {
      throw Error("Expected the local Software Factory dev script on 127.0.0.1:3410");
    }
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    if (deps.some(name => !fs.existsSync("node_modules/" + name + "/package.json"))) {
      process.exit(10);
    }
  ' || return $?
  [[ -x node_modules/.bin/next ]] || return 10
}

check_app
case $? in
  0) ;;
  10)
    echo "Installing missing Software Factory dependencies in $PWD ..."
    if [[ -f package-lock.json ]]; then
      npm ci --workspaces=false || fail "npm ci failed. Check the error above and registry access."
    else
      npm install --workspaces=false || fail "npm install failed. Check the error above and registry access."
    fi
    check_app || fail "Dependency check failed after installation. Check Node, npm and the local Next.js binary."
    ;;
  *) fail "App check failed. Check the error above and use Node.js 22 LTS." ;;
esac

echo "When Next.js is ready, run this in another Terminal window to open the page: lm web open"
echo "Keep this window open. Press Control-C to stop the UI."
npm run dev || fail "Dev server exited with an error. See the output above and check whether port 3410 is in use."
