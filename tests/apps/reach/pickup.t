#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=test-lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
export SNO_PROFILE_DIR="$WORK/profile" SNO_REACH_RING_LOG="$WORK/rings.jsonl" SNO_REACH_RATE_LIMIT_MAX=20
unset ORCA_TAB_ID
participants
TEST_PANE="$(jq -r .identity.value "$STATE/$RECEIVER/reachable.json")"
invoke pickup; expect_rc 0
[[ ! -s "$WORK/out" ]] || fail 'empty mailbox emitted a continuation'

send_fixture() {
  card "$1" "$SENDER" "$2" "$3" pickup "${4:-}" >"$WORK/card"
  invoke send --as "$SENDER" --no-ring <"$WORK/card"; expect_rc 0
}
job="job@$HOST"; question="question@$HOST"; cc="cc@$HOST"; old="old@$HOST"; watch="watch@$HOST"
send_fixture "$job" "$RECEIVER" decision
send_fixture "$question" "$RECEIVER" question $'X-State: requires-action\nIn-Reply-To: <work@local>\nReferences: <work@local>'
send_fixture "$cc" "$OTHER" decision "Cc: Observer <$RECEIVER>"
send_fixture "$old" "$RECEIVER" decision
old_path="$(message_path "$RECEIVER" "$old")"
touch -t 200001010000 "$old_path"
send_fixture "$watch" "$RECEIVER" decision $'Auto-Submitted: auto-generated\nX-Name: agent-window'
job_path="$(message_path "$RECEIVER" "$job")"
question_path="$(message_path "$RECEIVER" "$question")"
cc_path="$(message_path "$RECEIVER" "$cc")"
watch_path="$(message_path "$RECEIVER" "$watch")"
tries="$STATE/$RECEIVER/tries.jsonl"

invoke pickup; expect_rc 0
has "$WORK/out" "Card: $job_path"
has "$WORK/out" "From: Fixture <$SENDER>"
has "$WORK/out" "Subject: [DECISION] $job"
has "$WORK/out" 'Reply --state accepted'
has "$WORK/out" "Card: $question_path"
has "$WORK/out" 'Other work keeps its state.'
has "$WORK/out" "Card: $watch_path"
has "$WORK/out" 'Read the watch report.'
has "$WORK/out" "sno reach dismiss --as developer.human@$HOST --card <card>"
if grep -Fq -e "$cc_path" -e "$old_path" "$WORK/out"; then fail 'Cc or pre-upgrade mail appeared in pickup'; fi
jq -se --arg job "<$job>" --arg question "<$question>" '
  sort_by(.msg_id) | map([.msg_id,.kind]) == [[$job,"pickup"],[$question,"pickup"]]
' "$tries" >/dev/null || fail 'pickup did not record exactly the two ordinary offers'
[[ -f "$job_path" && ! -s "$STATE/$RECEIVER/seen.jsonl" ]] || fail 'pickup marked the task seen or moved it'

age() {
  jq -c '.at = "2000-01-01T00:00:00Z"' "$tries" >"$WORK/aged"
  cat "$WORK/aged" >"$tries"
}
invoke pickup; expect_rc 0
[[ ! -s "$WORK/out" ]] || fail 'immediate pickup repeated an offer'
for count in 2 3; do
  age
  invoke pickup; expect_rc 0
  has "$WORK/out" "Card: $job_path"
  has "$WORK/out" "Card: $question_path"
  if grep -Fq -- "$watch_path" "$WORK/out"; then fail 'pickup repeated a watch report'; fi
  [[ "$(wc -l <"$tries")" == "$((2 * count))" ]] || fail 'unexpected number of pickup tries'
done
age
invoke pickup; expect_rc 0
[[ ! -s "$WORK/out" ]] || fail 'pickup exceeded three tries'

report="report@$HOST"
send_fixture "$report" "$RECEIVER" status
report_path="$(message_path "$RECEIVER" "$report")"
cur="$STATE/$RECEIVER/cur/${report_path##*/}:2,S"
mv -- "$report_path" "$cur"
invoke pickup; expect_rc 0
has "$WORK/out" "Card: $cur"
has "$WORK/out" "sno reach dismiss --as $RECEIVER --card"
[[ -f "$cur" ]] || fail 'pickup moved an offered report'

# The command offered with a report must work exactly as printed.
for type in done result approval failure; do
  report="$type-report@$HOST"
  send_fixture "$report" "$RECEIVER" "$type"
  report_path="$(message_path "$RECEIVER" "$report")"
  invoke pickup; expect_rc 0
  has "$WORK/out" "Card: $report_path"
  offered="$(sed -n 's/^Read the card, then run sno reach \(dismiss .*\)\.$/\1/p' "$WORK/out")"
  [[ -n "$offered" ]] || { cat "$WORK/out" >&2; fail "pickup offered no dismiss command for a $type card"; }
  eval "invoke $offered"; expect_rc 0
  [[ ! -e "$report_path" ]] || fail "the $type card is still open"
done

lost="interrupted@$HOST"
send_fixture "$lost" "$RECEIVER" decision
lost_path="$(message_path "$RECEIVER" "$lost")"
# Fill the hook's pipe and close its reader after the claim, simulating the hook
# losing its output before any continuation can be received.
SNO_REACH_ROOT="$STATE" SNO_REACH_ADDR="$RECEIVER" python3 - "$REACH" "$tries" "<$lost>" <<'PY'
import json
import os
from pathlib import Path
import subprocess
import sys
import time

reach, tries, message_id = sys.argv[1:]
read_fd, write_fd = os.pipe()
os.set_blocking(write_fd, False)
try:
    while True:
        os.write(write_fd, b"x" * 4096)
except BlockingIOError:
    pass
os.set_blocking(write_fd, True)
with subprocess.Popen([reach, "pickup"], stdout=write_fd) as pickup:
    os.close(write_fd)
    deadline = time.monotonic() + 2
    try:
        while time.monotonic() < deadline and pickup.poll() is None:
            if any(json.loads(line)["msg_id"] == message_id
                   for line in Path(tries).read_text().splitlines()):
                break
            time.sleep(0.01)
        else:
            raise SystemExit("pickup did not claim the interrupted offer")
    finally:
        pickup.terminate()
        os.close(read_fd)
PY
[[ -f "$lost_path" ]] || fail 'interrupted pickup consumed the card'
invoke pickup; expect_rc 0
[[ ! -s "$WORK/out" ]] || fail 'interrupted pickup retried before its interval'
age
invoke pickup; expect_rc 0
has "$WORK/out" "Card: $lost_path"

age
export PICKUP_CARD="$lost_path" PICKUP_FIND="$(command -v find)"
mkdir "$WORK/bin"
cat >"$WORK/bin/find" <<'SH'
#!/usr/bin/env bash
if [[ "$1" == "${PICKUP_CARD%/*}" && "${2:-}" == "${PICKUP_CARD%/*/*}/cur" ]]; then
    printf '%s\0' "$PICKUP_CARD"
    exec sleep 4
fi
exec "$PICKUP_FIND" "$@"
SH
chmod +x "$WORK/bin/find"
PATH="$WORK/bin:$PATH" invoke pickup; expect_rc 124
has "$WORK/out" "Card: $PICKUP_CARD"
jq -se --arg id "<$lost>" '[.[] | select(.msg_id == $id and .kind == "pickup")] | length == 3' "$tries" >/dev/null

expired="expired@$HOST"; replaced="replaced@$HOST"; replacement="replacement@$HOST"
SNO_REACH_RATE_LIMIT_MAX=20 send_fixture "$expired" "$RECEIVER" decision 'Expiry-Date: Sat, 01 Jan 2000 00:00:00 +0000'
SNO_REACH_RATE_LIMIT_MAX=20 send_fixture "$replaced" "$RECEIVER" decision
SNO_REACH_RATE_LIMIT_MAX=20 send_fixture "$replacement" "$RECEIVER" decision "Supersedes: <$replaced>"
replacement_path="$(message_path "$RECEIVER" "$replacement")"
mv -- "$replacement_path" "$STATE/$RECEIVER/cur/${replacement_path##*/}:2,T"
invoke pickup; expect_rc 0
if grep -F -e "Subject: [DECISION] $expired" -e "Subject: [DECISION] $replaced" "$WORK/out"; then
  fail 'pickup offered expired or superseded work'
fi
jq -se --arg expired "<$expired>" --arg replaced "<$replaced>" '
  all(.[]; .msg_id != $expired and .msg_id != $replaced)
' "$tries" >/dev/null || fail 'pickup recorded a try for expired or superseded work'
invoke inbox --as "$RECEIVER"; expect_rc 0
has "$WORK/out" "[DECISION] $job"
if grep -F -e "[DECISION] $expired" -e "[DECISION] $replaced" "$WORK/out"; then
  fail 'inbox listed expired or superseded work'
fi
pass 'pickup claims To mail before printing, leaves its flags intact and retries within the bound'

# A wake refused because a person is typing in the recipient's box typed nothing: the card is
# offered when that agent's turn ends, and the refused wake is not one of the card's three tries.
drafter="draft.seat@$HOST"; typed="typed-$$@$HOST"
initialize "$drafter" Drafter
draft_pane="$(tmux -L "$SERVER" new-window -d -P -F '#{pane_id}' -t proof "printf '\\342\\200\\272 half a sentence\\n'; exec cat")"
for ((i = 0; i < 100; i++)); do tmux -L "$SERVER" capture-pane -p -t "$draft_pane" | grep -q 'half a sentence' && break; sleep 0.05; done
reach register --as "$drafter" --channel tmux --handle "$draft_pane"
card "$typed" "$SENDER" "$drafter" decision pickup >"$WORK/card"
invoke send --as "$SENDER" <"$WORK/card"; expect_rc 0
for ((i = 0; i < 300; i++)); do grep -F "<$typed>" "$WORK/rings.jsonl" 2>/dev/null | grep -q busy && break; sleep 0.1; done
grep -F "<$typed>" "$WORK/rings.jsonl" | grep -q busy || fail "the wake into a typed draft was not refused as busy: $(cat "$WORK/rings.jsonl")"
# The refused wake still spaces the next wake by five minutes; only the turn-end pickup passes it.
invoke __try --as "$drafter" --card "$(message_path "$drafter" "$typed")" --kind ring; expect_rc 1
has "$WORK/out" 'less than 300 seconds'
TEST_PANE="$draft_pane"
invoke pickup; expect_rc 0
has "$WORK/out" "Card: $(message_path "$drafter" "$typed")"
[[ "$(jq -rs --arg id "<$typed>" '[.[] | select(.msg_id == $id) | .kind] | join(",")' "$STATE/$drafter/tries.jsonl")" == skip,pickup ]] ||
  fail "a busy wake was counted as a try: $(cat "$STATE/$drafter/tries.jsonl")"
pass 'a card whose wake was refused as busy is offered at the next turn end'

# A seat keeps every card it has handled, and pickup has under three seconds: handled cards must not
# use that time, or a busy seat's turn ends with nothing offered.
fresh="fresh-$$@$HOST"
SNO_REACH_RATE_LIMIT_MAX=40 card "$fresh" "$SENDER" "$drafter" decision pickup >"$WORK/card"
SNO_REACH_RATE_LIMIT_MAX=40 invoke send --as "$SENDER" --no-ring <"$WORK/card"; expect_rc 0
fresh_path="$(message_path "$drafter" "$fresh")"
for ((i = 0; i < 300; i++)); do
  flags=ST; ((i % 2)) && flags=RS
  cp -- "$fresh_path" "$STATE/$drafter/cur/handled-$i.${fresh_path##*/}:2,$flags"
done
invoke pickup; expect_rc 0
has "$WORK/out" "Card: $fresh_path"
if grep -Fq "handled-" "$WORK/out"; then fail 'pickup offered a card flagged trashed or replied'; fi
pass 'pickup offers new work in time when the seat holds hundreds of handled cards'
