# Test stand-in for `xcode-select --install`: that returns at once and Apple's window does the rest.
# Here "Apple's window" finishes a moment later, in the test's own developer folder.
( sleep 3; mkdir -p "$DEVELOPER_DIR/usr/bin"; printf '#!/bin/sh\nexec /Library/Developer/CommandLineTools/usr/bin/git "$@"\n' > "$DEVELOPER_DIR/usr/bin/git"; chmod +x "$DEVELOPER_DIR/usr/bin/git" ) >/dev/null 2>&1 &
echo "xcode-select: note: install requested for command line developer tools"
