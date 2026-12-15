#!/bin/sh
# Launch TabDesk on the local X display. The projects folder is the app's own
# setting (chosen at first run, changeable in Settings); TABDESK_PROJECTS_DIR
# in the environment overrides it for a single run without persisting.
export DISPLAY="${DISPLAY:-:0}"
# new-session refuses inside an existing tmux client, and the ptys inherit our
# environment — launching from a tmux'd SSH session must not poison them.
unset TMUX

# GUI sessions only source .profile, not .bashrc — Agent Runtimes installed
# under runtime-specific or user-local bin directories would otherwise be
# missed on startup. Keep this ordered list aligned with
# AgentRuntimes.bootstrapPath() in runtimes/index.js and runtimes/definitions/*.js.
HOME="${HOME:-$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6)}"
HOME="${HOME:-/home/$(id -un)}"
EXTRA_PATH=""
for dir in \
  "$HOME/.codex/bin" \
  "$HOME/.opencode/bin" \
  "$HOME/.kimi-code/bin" \
  "$HOME/.grok/bin" \
  "$HOME/.local/bin" \
  "$HOME/.npm-global/bin" \
  "$HOME/bin"
do
  case ":$PATH:$EXTRA_PATH:" in
    *":$dir:"*) ;;
    *) [ -d "$dir" ] && EXTRA_PATH="${EXTRA_PATH:+$EXTRA_PATH:}$dir" ;;
  esac
done
[ -n "$EXTRA_PATH" ] && PATH="$EXTRA_PATH${PATH:+:$PATH}"
export PATH

cd "$(dirname "$0")" || exit 1
exec ./node_modules/.bin/electron . "$@"
