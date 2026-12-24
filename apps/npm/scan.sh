#!/bin/bash
# Scans a packed npm package for secrets with gitleaks, LM's source archive inside it included.
#   apps/npm/scan.sh apps/npm/out/loxomi-<version>.tgz
# It downloads a pinned gitleaks for Macs with Apple silicon and checks it. GITLEAKS=<file> uses another one.
set -euo pipefail
version=8.30.1
sha256=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5
package=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -z "${GITLEAKS:-}" ]; then
  curl -fsSL --proto '=https' -o "$work/gitleaks.tar.gz" "https://github.com/gitleaks/gitleaks/releases/download/v$version/gitleaks_${version}_darwin_arm64.tar.gz"
  echo "$sha256  $work/gitleaks.tar.gz" | shasum -a 256 -c -
  mkdir "$work/bin" && tar -xzf "$work/gitleaks.tar.gz" -C "$work/bin" gitleaks
  GITLEAKS=$work/bin/gitleaks
fi
mkdir "$work/scan" "$work/scan/source"
tar -xzf "$package" -C "$work/scan"
tar -xf "$work/scan/package/lm/lm-source.tar" -C "$work/scan/source"
cd "$work/scan"
"$GITLEAKS" dir . --config "$here/gitleaks.toml" --redact --verbose --no-banner
