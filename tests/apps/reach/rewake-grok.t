#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=test-lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
unset ORCA_TAB_ID

# Grok resumes its own closed conversation without a scheduled handoff.
export SNO_PROFILE_DIR="$WORK/grok-profile" GROK_FIXTURE="$WORK"
mkdir -p "$SNO_PROFILE_DIR/station/agents"
grok_seat="grok.seat@$HOST"; grok_card="grok-waiting@$HOST"
initialize "$SENDER" Sender
initialize "$grok_seat" Grok
SNO_REACH_HARNESS=grok register "$grok_seat"
grok_pane="$TEST_PANE"
invoke rewake; expect_rc 0
jq -nc --arg address "$grok_seat" '
  {event:"session-end",harness:"grok",sessionId:"grok-test-session",at:"2026-11-18T10:00:00.000Z",reachAddress:$address,input:{}}
' >"$SNO_PROFILE_DIR/station/agents/grok.jsonl"
tmux -L "$SERVER" kill-pane -t "$grok_pane"
cat >"$WORK/test-bin/grok" <<'SH'
#!/usr/bin/env bash
printf '%s\0' "$@" >"$GROK_FIXTURE/grok-argv"
for ((i = 0; i < 100; i++)); do
  [[ ! -e "$GROK_FIXTURE/grok-release" ]] || exit 23
  sleep 0.05
done
touch "$GROK_FIXTURE/grok-returned-too-soon"
exit 24
SH
chmod +x "$WORK/test-bin/grok"
card "$grok_card" "$SENDER" "$grok_seat" decision grok-waiting >"$WORK/card"
invoke send --as "$SENDER" --no-ring <"$WORK/card"; expect_rc 0
invoke rewake; expect_rc 0
for ((i = 0; i < 100; i++)); do
  [[ -s "$WORK/grok-argv" ]] && break
  sleep 0.05
done
mapfile -d '' -t grok_argv <"$WORK/grok-argv"
[[ "${#grok_argv[@]}" == 4 && "${grok_argv[0]}" == -p && "${grok_argv[2]}" == --resume &&
   "${grok_argv[3]}" == grok-test-session && "${grok_argv[1]}" == *"Message-ID <$grok_card>"* ]] ||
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
grok_unstarted="grok-unstarted@$HOST"
card "$grok_unstarted" "$SENDER" "$grok_seat" decision grok-unstarted >"$WORK/card"
invoke send --as "$SENDER" --no-ring <"$WORK/card"; expect_rc 0
invoke rewake; expect_rc 74
message_path "$grok_seat" "$grok_unstarted" >/dev/null
[[ ! -e "$SNO_PROFILE_DIR/station/handoff" ]] || fail 'failed Grok start wrote a handoff'
pass 'a Grok process that cannot start leaves the card in the inbox'
