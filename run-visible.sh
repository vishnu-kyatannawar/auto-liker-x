#!/bin/bash
# Run the LinkedIn bot AppImage with a visible browser on the desktop session (cron has no display).
# LinkedIn's Cloudflare check blocks headless Chromium, so the deployed .env sets HEADLESS=false.
# Takes DISPLAY, XAUTHORITY (its name changes every login), WAYLAND_DISPLAY, XDG_RUNTIME_DIR
# and DBUS_SESSION_BUS_ADDRESS from the running desktop session:
#   - KDE Plasma: from plasmashell's environment.
#   - niri: from the systemd user session, which niri fills in (niri's own process does not
#     carry them). The variables there outlive a logout, so they are only read while niri runs.
# With neither running, nobody is logged in: the run is skipped with exit 3.
# Deploy next to linkedin-bot.AppImage and point the cron line at it:
#   17 * * * * cd ~/apps/linked-bot && ./run-visible.sh >> cron-output.log 2>&1
cd "$(dirname "$(readlink -f "$0")")" || exit 1

uid=$(id -u)
SESSION_VARS='^(DISPLAY|XAUTHORITY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|NIRI_SOCKET)='

if pid=$(pgrep -u "$uid" -x plasmashell | head -1) && [ -n "$pid" ]; then
  while IFS= read -r -d '' kv; do
    case "$kv" in
      DISPLAY=*|XAUTHORITY=*|WAYLAND_DISPLAY=*|XDG_RUNTIME_DIR=*|DBUS_SESSION_BUS_ADDRESS=*) export "$kv" ;;
    esac
  done < "/proc/$pid/environ"
  exec ./linkedin-bot.AppImage
fi

if ! pgrep -u "$uid" -x niri >/dev/null; then
  echo "$(date '+%F %T') No desktop session (neither plasmashell nor niri running); skipping this run."
  exit 3
fi
while IFS= read -r kv; do
  export "$kv"
done < <(XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$uid}" systemctl --user show-environment | grep -E "$SESSION_VARS")
if [ -z "$DISPLAY" ] && [ -z "$WAYLAND_DISPLAY" ]; then
  echo "$(date '+%F %T') niri is running but the systemd user session has no DISPLAY or WAYLAND_DISPLAY; skipping this run."
  exit 3
fi

# The niri rule from setup-niri-rule.sh opens the bot window unfocused on the workspace named
# "bot". A workspace named in niri's config appears at the top of the list, shifting
# index-based workspace keys, so the run names the always-empty last workspace instead and
# drops the name afterwards, which lets niri remove the workspace once the window is gone.
named=
if [ -n "$NIRI_SOCKET" ] && command -v jq >/dev/null; then
  workspaces=$(niri msg -j workspaces)
  if ! jq -e 'any(.[]; .name == "bot")' <<<"$workspaces" >/dev/null; then
    output=$(niri msg -j focused-output | jq -r '.name')
    last=$(jq -r --arg o "$output" '[.[] | select(.output == $o) | .idx] | max' <<<"$workspaces")
    if [ "$last" != null ] && niri msg action set-workspace-name --workspace "$last" bot; then
      named=1
    fi
  fi
fi

./linkedin-bot.AppImage
rc=$?
[ -n "$named" ] && niri msg action unset-workspace-name bot
exit $rc
