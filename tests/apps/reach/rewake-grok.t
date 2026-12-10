#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=test-lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
unset ORCA_TAB_ID

# Grok resumes its own closed conversation without a scheduled handoff.
export SNO_PROFILE_DIR="$WORK/grok-profile" GROK_FIXTURE="$WORK" GROK_HOME="$TEST_HOME/.grok"
mkdir -p "$SNO_PROFILE_DIR/station/agents" "$GROK_HOME"
grok_seat="grok.seat@$HOST"
grok_card="grok-waiting@$HOST"; second_card="grok-second@$HOST"
initialize "$SENDER" Sender
initialize "$grok_seat" Grok
SNO_REACH_HARNESS=grok register "$grok_seat"
grok_pane="$TEST_PANE"
jq -nc --arg address "$grok_seat" '
  {event:"session-end",harness:"grok",sessionId:"grok-test-session",at:"2026-11-18T10:00:00.000Z",reachAddress:$address,input:{}}
' >"$SNO_PROFILE_DIR/station/agents/grok.jsonl"
tmux -L "$SERVER" kill-pane -t "$grok_pane"
cat >"$WORK/test-bin/grok" <<'SH'
#!/bin/bash
if [[ "$2" == fixture-holder ]]; then
  printf '[{"session_id":"grok-test-session","pid":%s,"opened_at":1796911200}]\n' "$$" >"$GROK_HOME/active_sessions.json"
  read -r
  exit
fi
printf '%s\0' "$@" >"$GROK_FIXTURE/grok-argv"
for ((i = 0; i < 100; i++)); do
  [[ ! -e "$GROK_FIXTURE/grok-release" ]] || exit 23
  sleep 0.05
done
touch "$GROK_FIXTURE/grok-returned-too-soon"
exit 24
SH
chmod +x "$WORK/test-bin/grok"
invoke rewake; expect_rc 0
for id in "$grok_card" "$second_card"; do
  card "$id" "$SENDER" "$grok_seat" decision "${id%@*}" >"$WORK/card"
  invoke send --as "$SENDER" --no-ring <"$WORK/card"; expect_rc 0
done
printf -v holder_command 'export GROK_HOME=%q; exec %q -p fixture-holder --resume grok-test-session' \
  "$GROK_HOME" "$WORK/test-bin/grok"
tmux -L "$SERVER" new-window -d -t proof "$holder_command"
sessions="$GROK_HOME/active_sessions.json"
for ((i = 0; i < 100; i++)); do
  [[ -s "$sessions" ]] && break
  sleep 0.05
done
[[ -s "$sessions" ]] || fail 'the headless Grok fixture did not register its session'
invoke rewake; expect_rc 0
tries="$STATE/$grok_seat/tries.jsonl"
[[ ! -s "$tries" ]] || fail 'rewake spent tries while the Grok session was held'
[[ ! -e "$WORK/grok-argv" ]] || fail 'rewake started Grok while the session was held'
message_path "$grok_seat" "$grok_card" >/dev/null
message_path "$grok_seat" "$second_card" >/dev/null
pass 'two cards stay in the inbox without spending tries while headless Grok holds their session'

jq '. + [.[0] + {session_id:"another-session", opened_at:1796911201}]' "$sessions" >"$WORK/new-sessions"
mv "$WORK/new-sessions" "$sessions"
invoke rewake; expect_rc 0
jq -es 'length == 1 and .[0].kind == "resume"' "$tries" >/dev/null ||
  fail 'rewake did not spend exactly one resume try for two waiting cards'
for ((i = 0; i < 100; i++)); do
  [[ -s "$WORK/grok-argv" ]] && break
  sleep 0.05
done
mapfile -d '' -t grok_argv <"$WORK/grok-argv"
resumed="$(jq -r '.msg_id' "$tries")"
case "$resumed" in
  "<$grok_card>") grok_unstarted="$second_card" ;;
  "<$second_card>") grok_unstarted="$grok_card" ;;
  *) fail 'rewake did not claim either waiting card' ;;
esac
[[ "${#grok_argv[@]}" == 4 && "${grok_argv[0]}" == -p && "${grok_argv[2]}" == --resume &&
   "${grok_argv[3]}" == grok-test-session && "${grok_argv[1]}" == *"Message-ID $resumed"* ]] ||
  fail 'Grok was not given the waiting card cue and the recorded session ID'
[[ ! -e "$WORK/grok-returned-too-soon" ]] || fail 'rewake waited for Grok to finish'
touch "$WORK/grok-release"
for ((i = 0; i < 100; i++)); do
  grep -Fq 'exit 23' "$STATE/reach.log" && break
  sleep 0.05
done
has "$STATE/reach.log" 'exit 23'
[[ ! -e "$SNO_PROFILE_DIR/station/handoff" ]] || fail 'Grok rewake wrote a handoff'
pass 'a closed Grok seat resumes headless and records the result after rewake returns'

printf '#!%s\n' "$WORK/missing-interpreter" >"$WORK/test-bin/grok"
invoke rewake; expect_rc 74
message_path "$grok_seat" "$grok_unstarted" >/dev/null
[[ ! -e "$SNO_PROFILE_DIR/station/handoff" ]] || fail 'failed Grok start wrote a handoff'
pass 'a Grok process that cannot start leaves the card in the inbox'
