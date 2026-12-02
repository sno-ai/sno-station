#!/usr/bin/env bash
# Local integration counterpart of QCG-22; ACK actors are not live AI agents.
set -Eeuo pipefail
# shellcheck source=test-lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
participants
work="forward-$$"; id="forward-$$@$HOST"
card "$id" "$SENDER" "$RECEIVER" question "$work" "Reply-To: Continuing <$OTHER>" >"$WORK/question"
invoke send --as "$SENDER" --no-ring <"$WORK/question"; expect_rc 0
original="$(message_path "$RECEIVER" "$id")"
invoke reply --as "$RECEIVER" --card "$original" --state accepted <<<'accepted'; expect_rc 0
invoke inbox --as "$OTHER"; expect_rc 0
acceptance="$(awk 'NR==1 {print $1}' "$WORK/out")"
[[ "$(header x-state "$acceptance")" == accepted ]]
[[ "$("$APP/vendor/bin/maddr" -a -h to: "$acceptance")" == "$OTHER" ]]
invoke unregister --as "$SENDER"; expect_rc 0
invoke reply --as "$RECEIVER" --card "$original" --state completed <<<'continuing recipient nonce'
expect_rc 0
invoke wait --as "$OTHER" --reply-to "<$id>" --timeout 0; expect_rc 0
answer="$(<"$WORK/out")"
[[ "$("$APP/vendor/bin/maddr" -a -h to: "$answer")" == "$OTHER" ]]
has "$answer" 'continuing recipient nonce'
[[ -z "$(find "$STATE/$SENDER/new" "$STATE/$SENDER/cur" -type f -print -quit)" ]]
pass 'acceptance and completion use the continuing recipient after original author unregisters'

# The acceptance and the completion each wake the continuing recipient in the background; let both
# wakes record their try before the snapshots below compare the state.
for ((i = 0; i < 100; i++)); do
  [[ "$(wc -l <"$STATE/$OTHER/tries.jsonl" 2>/dev/null | tr -d ' ')" == 2 ]] && break
  sleep 0.1
done

for value in '' 'Team Lead.invalid@host'; do
  card "invalid-$RANDOM@$HOST" "$OTHER" "$RECEIVER" question invalid "Reply-To: $value" >"$WORK/invalid"
  snapshot >"$WORK/before"
  invoke send --as "$OTHER" --no-ring <"$WORK/invalid"
  [[ "$RC" != 0 ]] || fail 'blank or invalid Reply-To was delivered'
  snapshot >"$WORK/after"; cmp "$WORK/before" "$WORK/after"
done
pass 'blank and malformed Reply-To refuse before delivery'

# The asker reads the acceptance while the answerer's reply is scanning the mailboxes: the acceptance
# moves from new/ to cur/ and gains a flag, so its file name changes under the scan.
work="moved-$$"; id="moved-$$@$HOST"
card "$id" "$RECEIVER" "$OTHER" question "$work" >"$WORK/question"
invoke send --as "$RECEIVER" --no-ring <"$WORK/question"; expect_rc 0
original="$(message_path "$OTHER" "$id")"
invoke reply --as "$OTHER" --card "$original" --state accepted <<<'accepted'; expect_rc 0
acceptance="$(grep -lx 'X-State: accepted' "$STATE/$RECEIVER"/new/*)"
[[ -n "$acceptance" && "$acceptance" != *$'\n'* ]] || fail 'the asker did not receive exactly one acceptance'
mkdir "$WORK/reader"
real_date="$(command -v date)"
cat >"$WORK/reader/date" <<SH
#!/usr/bin/env bash
if [[ " \$* " == *" -d "* && ! -e "$WORK/read" ]]; then
  : >"$WORK/read"
  mv -- "$acceptance" "$STATE/$RECEIVER/cur/${acceptance##*/}:2,S"
fi
exec "$real_date" "\$@"
SH
chmod +x "$WORK/reader/date"
PATH="$WORK/reader:$PATH" invoke reply --as "$OTHER" --card "$original" --state completed <<<'done'
[[ -e "$WORK/read" ]] || fail 'the reply never read a message date, so the acceptance was not moved during it'
expect_rc 0
pass 'completion finds its acceptance after the asker read it during the scan'
