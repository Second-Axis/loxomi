# LM points ZDOTDIR here for an agent's shells (../shellGuard.ts). Each startup file reads the user's own one first.
unset ZDOTDIR
[[ -r $HOME/.zshenv ]] && . "$HOME/.zshenv"
export LOXOMI_ZDOTDIR=${ZDOTDIR:-$HOME} ZDOTDIR=$LOXOMI_GUARD
. "$LOXOMI_GUARD/shell.sh"
