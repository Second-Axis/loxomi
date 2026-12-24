# Read by every zsh and bash that Claude Code or Codex opens for an LM agent, and by the scripts they run (../shellGuard.ts).
if [ -n "${LOXOMI_JOB:-}" ]; then
  if [ "${LOXOMI_SHELL:-}" != "$LOXOMI_JOB" ]; then
    # The mark of all that this command starts. macOS hides it for its own programs, so the shell's number is kept too.
    export LOXOMI_SHELL="$LOXOMI_JOB"
    true 2>/dev/null >|"$LOXOMI_SHELLS/$$"
  fi
  # Before /usr/bin itself. macOS lists other folders whose names end the same way.
  case ":$PATH:" in *":$LOXOMI_GUARD/bin:"*":/usr/bin:"*) ;; *) export PATH="$LOXOMI_GUARD/bin:$PATH" ;; esac

  # `kill` is built into the shell, so PATH can't replace it. The built-in one still lists signals (-l), asks whether a
  # process is there (-0) and stops this shell's own jobs (%1).
  function kill {
    local word first=^ own=
    case "${1-}" in -l | -L | -0) own=1 ;; esac
    if [ -z "$own" ]; then
      for word in "$@"; do
        case "$first$word" in
          %* | ^%*) own=1 ;;
          ^-*) ;;
          *) own=; break ;;
        esac
        first=
      done
    fi
    if [ -n "$own" ]; then builtin kill "$@"; else "$LOXOMI_GUARD/bin/kill" "$@"; fi
  }
  function pkill { "$LOXOMI_GUARD/bin/pkill" "$@"; }
  function killall { "$LOXOMI_GUARD/bin/killall" "$@"; }
fi
