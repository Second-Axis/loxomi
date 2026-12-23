#!/bin/zsh -f
set -eu
umask 077
cd "${0:A:h}"
export PATH="$HOME/.bun/bin:$PATH"
echo "Loxomi · Claude Code accounts"
echo "Enter one account at a time. Example name personal-1, tags personal,coding."
echo "Only paste a token at the hidden prompt. Press Enter at a blank name to finish."
exec bun --no-env-file packages/cli/src/accounts.ts setup
