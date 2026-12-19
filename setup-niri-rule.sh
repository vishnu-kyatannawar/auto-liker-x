#!/bin/bash
# Install a niri window rule for the bot's visible browser window, the niri counterpart of
# setup-kwin-rule.sh, so a cron run never takes focus from what you are working on. It matches
# the app-id that src/browserWindow.ts gives Chromium (--class=auto-liker-bot) and:
#   - opens the window without focus (open-focused false)
#   - floats it at 1280x800, the size src/browserWindow.ts asks for and the KDE runs use:
#     tiled, niri would size it to a column of its own width (about 940px on a 1920px screen)
#   - opens it on the workspace named "bot", which run-visible.sh names for the length of a run,
#     so it stays off the workspace you are looking at. Run by hand without that workspace, the
#     window opens unfocused on the current workspace.
# The rule goes in its own file, included from config.kdl. Safe to run again.
set -euo pipefail

DIR="${XDG_CONFIG_HOME:-$HOME/.config}/niri"
RULE_FILE=auto-liker-bot.kdl
INCLUDE="include \"./$RULE_FILE\""

cat >"$DIR/$RULE_FILE" <<'EOF'
// Auto-Liker bot browser: no focus, floating at 1280x800 on the "bot" workspace (installed by setup-niri-rule.sh).
window-rule {
    match app-id="^auto-liker-bot$"
    open-focused false
    open-on-workspace "bot"
    open-floating true
    default-column-width { fixed 1280; }
    default-window-height { fixed 800; }
}
EOF

grep -qxF "$INCLUDE" "$DIR/config.kdl" || printf '%s\n' "$INCLUDE" >>"$DIR/config.kdl"

niri validate -c "$DIR/config.kdl"
echo "niri rule for app-id 'auto-liker-bot' installed in $DIR/$RULE_FILE."
