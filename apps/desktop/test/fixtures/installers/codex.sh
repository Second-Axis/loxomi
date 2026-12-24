# Test stand-in for OpenAI's Codex installer: puts a FAKE codex in ~/.local/bin. No download, no account.
# LM_STUB_CODEX is that program, which the test compiles from ../codex-stub.ts before it starts.
set -eu
echo "==> Installing Codex CLI"
sleep "${LM_STUB_SECONDS:-2}"
mkdir -p "$HOME/.local/bin"
cp -c "$LM_STUB_CODEX" "$HOME/.local/bin/codex"
chmod +x "$HOME/.local/bin/codex"
echo "Codex CLI 0.0.0-stub installed successfully."
