#!/usr/bin/env bash
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/../test-lib.sh"

cat >"$WORK/test-bin/grok" <<'SH'
#!/bin/bash
"$@"
SH
cat >"$WORK/test-bin/claude" <<'SH'
#!/bin/bash
CLAUDE_PID=$$ "$@"
SH
cp -- "$WORK/test-bin/grok" "$WORK/test-bin/codex"
chmod +x "$WORK/test-bin/"{grok,claude,codex}
unset SNO_REACH_HARNESS CURSOR_INVOKED_AS ORCA_TAB_ID CODEX_THREAD_ID
tmux -L "$SERVER" -f /dev/null new-session -d -s proof cat
TEST_TMUX="$(tmux -L "$SERVER" display-message -p '#{socket_path},#{pid},0')"
TEST_PANE="$(tmux -L "$SERVER" display-message -pt proof '#{pane_id}')"
tool() {
    env -u SNO_REACH_ADDR HOME="$TEST_HOME" SNO_REACH_ROOT="$STATE" TMUX="$TEST_TMUX" TMUX_PANE="$TEST_PANE" \
        GROK_AGENT=1 GROK_AGENT_HOST_RUN_KIND="$1" CURSOR_AGENT=1 \
        CURSOR_CONVERSATION_ID=480d1a7c-f2ba-428c-a215-ba9f653343ca grok "${@:2}"
}

initialize "$RECEIVER" Grok
tool interactive "$REACH" register --as "$RECEIVER"
jq -e --arg pane "$TEST_PANE" '.harness == "grok" and .channel == "tmux" and
    .identity == {kind:"tmux-pane",value:$pane}' "$STATE/$RECEIVER/reachable.json" >/dev/null ||
    fail "Grok registered the wrong identity: $(jq -c '{harness,channel,identity}' "$STATE/$RECEIVER/reachable.json")"
[[ "$(tool interactive "$REACH" whoami)" == "$RECEIVER" ]] || fail 'interactive Grok did not find its pane seat'
pass 'a Grok tool with Cursor variables registers and finds its Grok tmux seat'

rc=0
address="$(tool headless "$REACH" whoami)" || rc=$?
[[ "$rc" == 1 && -z "$address" ]] || fail "headless Grok returned $rc and '$address' with an inherited pane"
rc=0
address="$(tool headless env SNO_REACH_ADDR="$RECEIVER" "$REACH" whoami)" || rc=$?
[[ "$rc" == 1 && -z "$address" ]] || fail "headless Grok returned $rc and '$address' with an inherited address"
pass 'headless Grok takes neither the inherited pane nor the inherited Reach address'

for agent in claude codex; do
    seat="nested.$agent@$HOST"
    pane="$(tmux -L "$SERVER" new-window -dP -F '#{pane_id}' -t proof cat)"
    initialize "$seat" "$agent"
    tool interactive "$agent" "$REACH" register --as "$seat" --channel tmux --handle "$pane"
    harness="$agent"
    [[ "$agent" != claude ]] || harness=claude-code
    [[ "$(jq -r .harness "$STATE/$seat/reachable.json")" == "$harness" ]] || fail "nested $agent lost its harness"
done
pass 'nested Claude Code and Codex keep their harness under a Grok tool'

cat >"$WORK/test-bin/sno" <<'SH'
#!/bin/bash
printf '%s\n' "$@" >>"$GROK_OBSERVATIONS"
SH
export GROK_OBSERVATIONS="$WORK/observations"
initialize "$SENDER" Sender
reach rewake
id="grok-pickup@$HOST"
card "$id" "$SENDER" "$RECEIVER" decision grok-pickup |
    tool interactive "$REACH" send --as "$SENDER" --no-ring
has "$GROK_OBSERVATIONS" '--from_harness=grok'
[[ -z "$(tool headless env SNO_REACH_ADDR="$RECEIVER" "$REACH" pickup)" ]] || fail 'headless Grok got a pickup offer'
tool interactive "$REACH" pickup >"$WORK/pickup"
has "$WORK/pickup" "Subject: [DECISION] $id"
pass 'Grok sends with its own harness and only its interactive pane can pick up waiting mail'
