# Test stand-in for Anthropic's Claude Code installer. It fails, as it does without a network.
echo "Setting up Claude Code..."
sleep 1
echo "curl: (6) Could not resolve host: downloads.claude.ai" >&2
exit 6
