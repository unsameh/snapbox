#!/bin/bash
# Double-click to remove SnapBox Helper (and the yt-dlp it downloaded, if any).
# Your saved videos stay where they are.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
python3 helper/snapbox_helper.py --uninstall
echo
read -r -p "Press Enter to close this window. " _
