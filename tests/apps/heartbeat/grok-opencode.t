#!/usr/bin/env bash
set -Eeuo pipefail
export LC_ALL=C
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${HEARTBEAT:-$HERE/../../../apps/heartbeat/bin/heartbeat}"
work="$(mktemp -d)"
socket="heartbeat-grok-$$"
trap 'tmux -L "$socket" kill-server 2>/dev/null || true; rm -rf -- "$work"' EXIT
export work HOME="$work/home" SHELL=/bin/bash HEARTBEAT_STATE="$work/state"
export GROK_HOME="$work/grok" PATH="$work/bin:/usr/bin:/bin"
unset HEARTBEAT_OWNER TMUX TMUX_PANE ANTIGRAVITY_CONVERSATION_ID GROK_SESSION_ID OPENCODE_SESSION_ID
mkdir -p "$HOME" "$GROK_HOME" "$work/bin"

cat >"$work/bin/grok" <<'EOF'
#!/bin/bash
set -eu
if [[ ${1-} == --tool ]]; then shift; "$@"; exit; fi
if [[ ${1-} == --hold ]]; then
  shift
  export GROK_HOLDER_PID=$$
  printf '[{"session_id":"grok-held","pid":%s,"opened_at":1796911202}]\n' "$$" >"$GROK_HOME/active_sessions.json"
  "$@"
  exit
fi
if [[ ${1-} == -p && $# == 4 && $3 == --resume ]]; then
  if [[ $4 == grok-held && -n ${GROK_HOLDER_PID:-} ]] && kill -0 "$GROK_HOLDER_PID" 2>/dev/null; then
    printf "session '%s' is open in another grok process (pid %s); use --fork-session\n" "$4" "$GROK_HOLDER_PID" >&2
    exit 1
  fi
  printf '%s %s\n' "$4" "$2" >>"$work/resumed"
  exit 0
fi
[[ $# == 0 ]] || exit 2
while IFS= read -r line; do printf '%s\n' "$line" >>"$work/window"; done
EOF
cat >"$work/bin/opencode" <<'EOF'
#!/bin/bash
set -eu
if [[ ${1-} == --tool ]]; then shift; "$@"; exit; fi
[[ $# == 5 && $1 == api && $2 == POST && $3 == /api/session/ses_heartbeat/prompt && $4 == -d ]] || exit 2
text="$(jq -er '.text | strings' <<<"$5")"
if [[ $text == *'tick=2 ok'* ]]; then printf 'service refused prompt\n' >&2; exit 5; fi
printf '%s %s\n' "$3" "$text" >>"$work/inbox"
printf '{"data":{"id":"msg_heartbeat","delivery":"steer"}}\n'
EOF
cat >"$work/bin/grok-hook" <<'EOF'
#!/bin/bash
set -eu
if [[ -f "$work/first-hook" ]]; then
  jq '. + [.[0] + {session_id:"grok-new", opened_at:1796911201}]' "$GROK_HOME/active_sessions.json" >"$work/new-sessions"
  mv "$work/new-sessions" "$GROK_HOME/active_sessions.json"
fi
touch "$work/first-hook"
printf 'grok-progress\n'
EOF
chmod +x "$work/bin/"*
touch "$work/window" "$work/resumed" "$work/inbox"

failures=0
expect() {
  if grep -qF -- "$3" "$2"; then printf 'ok - %s\n' "$1"
  else printf 'not ok - %s (missing %s)\n' "$1" "$3"; failures=$((failures + 1)); fi
}
absent() {
  if grep -qF -- "$3" "$2"; then printf 'not ok - %s (unexpected %s)\n' "$1" "$3"; failures=$((failures + 1))
  else printf 'ok - %s\n' "$1"; fi
}

tmux -L "$socket" -f /dev/null new-session -d -s grok "exec '$work/bin/grok'"
read -r pane pid tmux_env < <(tmux -L "$socket" display-message -p -t grok '#{pane_id} #{pane_pid} #{socket_path},#{pid},0')
printf '[{"session_id":"grok-original","pid":%s,"opened_at":1796911200}]\n' "$pid" >"$GROK_HOME/active_sessions.json"
export TMUX="$tmux_env" TMUX_PANE="$pane" CLAUDE_CODE_SESSION_ID=claude-outside
GROK_SESSION_ID=grok-original GROK_AGENT_HOST_RUN_KIND=interactive CURSOR_AGENT=1 CURSOR_CONVERSATION_ID=cursor-outside \
  grok --tool "$SCRIPT" --interval 1s --label grok --log "$work/grok.log" --max-ticks 2 -- grok-hook >"$work/grok.arm"
expect 'Grok announces the original conversation' "$work/grok.arm" 'armed from Grok conversation grok-original'
expect 'Grok owns its watch even with Cursor and Claude variables' "$work/grok.log" 'owner=grok-original'
expect 'The open Grok window receives the first prompt' "$work/window" '[grok] tick=1 ok grok-progress'
absent 'After switching sessions, the window does not get the old session tick' "$work/window" '[grok] tick=2'
expect 'After switching sessions, the closed conversation receives a headless tick' "$work/resumed" '[grok] tick=2 ok grok-progress'
expect 'The headless tick uses the original session id' "$work/resumed" 'grok-original '

GROK_SESSION_ID=grok-closed GROK_AGENT_HOST_RUN_KIND=headless \
  grok --tool "$SCRIPT" --interval 1s --label closed --log "$work/closed.log" --max-ticks 2 -- echo closed-progress >"$work/closed.arm"
expect 'Headless Grok resumes from the second tick' "$work/resumed" '[closed] tick=2 ok closed-progress'
absent 'Headless Grok does not resume at arm time' "$work/resumed" '[closed] tick=1'
absent 'Headless Grok does not type into its inherited pane' "$work/window" '[closed]'

OPENCODE_SESSION_ID=ses_heartbeat opencode --tool "$SCRIPT" --interval 1s --label opencode --log "$work/oc.log" --max-ticks 3 \
  -- printf '%s\n' 'OpenCode "progress" \ path' >"$work/oc.arm"
expect 'OpenCode announces the session it will prompt' "$work/oc.arm" 'armed from OpenCode conversation ses_heartbeat'
expect 'OpenCode owns its watch' "$work/oc.log" 'owner=ses_heartbeat'
expect 'OpenCode logs delivery failures and the next tick still lands' "$work/oc.log" 'tick=2 opencode api delivery FAILED exit=5 stderr=service refused prompt'
expect 'The OpenCode session receives the literal text' "$work/inbox" '[opencode] tick=3 ok OpenCode "progress" \ path'
absent 'OpenCode does not steer the arming turn' "$work/inbox" '[opencode] tick=1'
absent 'OpenCode never uses its inherited pane' "$work/window" '[opencode]'

OPENCODE_SESSION_ID=ses_heartbeat opencode --tool "$SCRIPT" --interval 1s --label early --log "$work/early.log" --max-ticks 1 \
  -- echo early-progress >"$work/early.arm"
expect 'An ending in the first interval still reaches OpenCode' "$work/inbox" '[early] tick=1 STOPPED: reached --max-ticks 1'
absent 'The first ordinary tick stays in the log' "$work/inbox" '[early] tick=1 ok'

printf '#!/bin/bash\n"$@"\nexit $?\n' >"$work/bin/claude"
chmod +x "$work/bin/claude"
GROK_SESSION_ID=grok-original grok --tool claude "$SCRIPT" --interval 1s --label nested --log "$work/nested.log" \
  --max-ticks 1 -- echo nested >"$work/nested.arm"
expect 'Nested Claude owns its own watch' "$work/nested.log" 'owner=claude-outside'
absent 'Nested Claude does not prompt its parent Grok session' "$work/resumed" '[nested]'

env -u TMUX -u TMUX_PANE TMUX_TMPDIR="$work" GROK_SESSION_ID=grok-held GROK_AGENT_HOST_RUN_KIND=interactive \
  grok --hold "$SCRIPT" --interval 1s --label held --log "$work/held.log" --max-ticks 2 -- echo held-progress >"$work/held.arm"
expect 'Grok outside tmux tells the caller where ticks go' "$work/held.arm" "ticks only reach the log $work/held.log"
absent 'Grok outside tmux does not promise conversation messages' "$work/held.arm" 'Ticks arrive in this conversation'
absent 'Grok outside tmux does not promise a conversation ending' "$work/held.arm" 'an ending always arrives'
expect 'The held session still records the second tick' "$work/held.log" '[held] tick=2 ok held-progress'
expect 'The held session still records the ending' "$work/held.log" '[held] tick=2 STOPPED: reached --max-ticks 2'
absent 'Heartbeat does not try to resume the held session' "$work/held.log" 'is open in another grok process'
((failures == 0))
