# After /etc/zprofile, which puts the system folders first in PATH.
ZDOTDIR=$LOXOMI_ZDOTDIR
[[ -r $ZDOTDIR/.zprofile ]] && . "$ZDOTDIR/.zprofile"
ZDOTDIR=$LOXOMI_GUARD
. "$LOXOMI_GUARD/shell.sh"
