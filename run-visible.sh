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
# niri still focuses a window that opens on the workspace you are looking at when it has no
# other window, and focus-follows-mouse focuses it under the pointer, so the bot must never
# open on a workspace you can see:
#   - a "bot" name left by an interrupted run is dropped first; otherwise it keeps an empty
#     workspace in the middle of the list, the next run reuses it and Mod+<n> can land on it.
#   - while you are on the empty last workspace there is no other empty one, so the run waits
#     for you to leave it (up to 30 minutes, then skips this hour quietly).
#   - if the workspace cannot be named (no jq, no NIRI_SOCKET), the run is skipped with exit 3
#     rather than opening the window in front of you.
#   - the name is dropped however the run ends (EXIT, HUP, INT, TERM). Only a SIGKILL or a
#     niri that stopped answering can leave it, and the next run drops it then.
#   - runs never overlap (flock): an overlapping run would also fail on the browser profile
#     already in use, so it skips quietly and leaves the name to the run that set it.
# Return codes: 0 named, 1 cannot name, 2 you are on the empty last workspace.
name_bot_workspace() {
  local workspaces output last
  workspaces=$(niri msg -j workspaces) || return 1
  if jq -e 'any(.[]; .name == "bot" and .active_window_id == null)' <<<"$workspaces" >/dev/null; then
    niri msg action unset-workspace-name bot || return 1
    workspaces=$(niri msg -j workspaces) || return 1
  fi
  if jq -e 'any(.[]; .name == "bot")' <<<"$workspaces" >/dev/null; then
    echo "$(date '+%F %T') A \"bot\" workspace with a window on it already exists (another run?)."
    return 1
  fi
  output=$(niri msg -j focused-output | jq -r '.name') || return 1
  last=$(jq -c --arg o "$output" '[.[] | select(.output == $o)] | max_by(.idx)' <<<"$workspaces")
  [ "$last" != null ] || return 1
  jq -e '.is_active' <<<"$last" >/dev/null && return 2
  niri msg action set-workspace-name --workspace "$(jq -r '.idx' <<<"$last")" bot || return 1
  named=1
}

if [ -z "$NIRI_SOCKET" ] || ! command -v jq >/dev/null; then
  echo "$(date '+%F %T') niri is running but NIRI_SOCKET or jq is missing, so the bot window cannot be kept off your screen; skipping this run."
  exit 3
fi
exec 9>.run-visible.lock
if ! flock -n 9; then
  echo "$(date '+%F %T') The previous run is still going; skipping this run."
  exit 0
fi
named=
trap '[ -n "$named" ] && niri msg action unset-workspace-name bot' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
waited=0
while :; do
  name_bot_workspace
  case $? in
    0) break ;;
    1) echo "$(date '+%F %T') Could not name a background niri workspace \"bot\"; skipping this run."
       exit 3 ;;
  esac
  if [ "$waited" -ge 1800 ]; then
    echo "$(date '+%F %T') You stayed on the empty last niri workspace for 30 minutes; skipping this run."
    exit 0
  fi
  sleep 15
  waited=$((waited + 15))
done
[ "$waited" -gt 0 ] && echo "$(date '+%F %T') Waited ${waited}s for you to leave the empty last niri workspace."

# fd 9 is closed for the bot, so a browser left running after a crash cannot hold the lock.
./linkedin-bot.AppImage 9>&-
