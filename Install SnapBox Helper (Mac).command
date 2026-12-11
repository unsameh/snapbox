#!/bin/bash
# Double-click this file once. It sets up SnapBox Helper so SnapBox can start
# it by itself: no Terminal needed afterwards. It fetches yt-dlp from its
# official GitHub releases if you don't have it. Remove it again with
# "Uninstall SnapBox Helper (Mac).command".
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
# macOS's own Python stays put; Homebrew's moves when Homebrew upgrades it.
if [ -x /usr/bin/python3 ] && xcode-select -p >/dev/null 2>&1; then
  PYTHON=/usr/bin/python3
else
  PYTHON="$(command -v python3)"
fi
if [ -z "$PYTHON" ]; then
  echo "Python 3 is needed. macOS will offer to install it (the Command Line Tools): click Install, then open this file again."
  xcode-select --install 2>/dev/null
else
  "$PYTHON" helper/snapbox_helper.py --install
fi
echo
read -r -p "Press Enter to close this window. " _
