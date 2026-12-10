#!/usr/bin/env bash
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/../test-lib.sh"

cat >"$WORK/test-bin/opencode" <<'SH'
#!/bin/bash
"$@"
SH
cp -- "$WORK/test-bin/opencode" "$WORK/test-bin/opencode-pty"
cat >"$WORK/test-bin/claude" <<'SH'
#!/bin/bash
CLAUDE_PID=$$ "$@"
SH
chmod +x "$WORK/test-bin/"{opencode,opencode-pty,claude}
unset SNO_REACH_HARNESS CODEX_THREAD_ID
tmux -L "$SERVER" -f /dev/null new-session -d -s proof cat
TEST_TMUX="$(tmux -L "$SERVER" display-message -p '#{socket_path},#{pid},0')"
first="$(tmux -L "$SERVER" display-message -pt proof '#{pane_id}')"
second="$(tmux -L "$SERVER" new-window -dP -F '#{pane_id}' -t proof cat)"

tool() {
    env -u SNO_REACH_ADDR -u ORCA_TAB_ID HOME="$TEST_HOME" SNO_REACH_ROOT="$STATE" \
        TMUX="$TEST_TMUX" TMUX_PANE="$1" OPENCODE=1 OPENCODE_SESSION_ID="$2" "${@:3}"
}
initialize "$RECEIVER" OpenCode
initialize "$OTHER" Other
tool "$first" ses_first opencode "$REACH" register --as "$RECEIVER" --channel tmux --handle "$first"
tool "$second" ses_second opencode-pty "$REACH" register --as "$OTHER" --channel tmux --handle "$second"
# An API turn can carry the pane and address of a window that used to hold it.
tmux -L "$SERVER" kill-pane -t "$first"
[[ "$(tool "$first" ses_second opencode-pty env SNO_REACH_ADDR="$RECEIVER" "$REACH" whoami)" == "$OTHER" ]] ||
    fail 'the session did not win over the stale pane and inherited address'
[[ "$(tool "$second" ses_first opencode-pty "$REACH" whoami)" == "$RECEIVER" ]] ||
    fail 'the open pane hid the seat for the closed window'
if tool "$second" ses_unknown opencode "$REACH" whoami; then
    fail 'an unregistered OpenCode session took the pane seat'
fi
pass 'OpenCode tools resolve either registered session by id, including across a closed pane'

printf -v lookup 'env -i HOME=%q PATH=%q SNO_REACH_ROOT=%q OPENCODE_SESSION_ID=ses_second %q whoami >%q' \
    "$TEST_HOME" "$PATH" "$STATE" "$REACH" "$WORK/whoami"
tmux -L "$SERVER" run-shell "$lookup"
[[ "$(<"$WORK/whoami")" == "$OTHER" ]] || fail 'the session-only server hook environment did not identify the seat'
pass 'a session id alone identifies the seat outside an agent process'

tool "$second" ses_third opencode "$REACH" register --opencode-session ses_third
[[ "$(tool "$first" ses_third opencode-pty "$REACH" whoami)" == "$OTHER" ]] || fail 'the new session did not take the same seat'
if tool "$second" ses_second opencode-pty "$REACH" whoami; then fail 'the old session kept the seat'; fi
pass 're-binding a pane moves seat identity from the old session to the new one'

initialize "$SENDER" Claude
tool "$second" ses_third opencode-pty claude "$REACH" register --as "$SENDER" --channel tmux --handle "$second"
[[ "$(jq -r .harness "$STATE/$SENDER/reachable.json")" == claude-code ]] || fail 'nested Claude lost its harness'
pass 'Claude nested under an OpenCode tool still registers as Claude Code'
