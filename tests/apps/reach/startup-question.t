#!/usr/bin/env bash
# A window that waits at the coding agent's own startup question is not ready, and nobody is typing in it.
set -Eeuo pipefail
# shellcheck source=test-lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
initialize "$SENDER" Sender
initialize "$RECEIVER" Worker
register "$SENDER"
register "$RECEIVER"
invoke doctor --as "$RECEIVER"; expect_rc 0
has "$WORK/out" DOCTOR-OK
pass 'doctor accepts a window without a question'

# Claude Code 2.1.358 in a folder it has not seen, as captured with tmux.
cat >"$WORK/question" <<'SCREEN'
──────────────────────────────────────────────────
 Trust this repository and your home folder?
 /home/dev
 Opened from /home/dev/new-project
 Files here can run code without asking. Learn more

 ❯ No, exit
   Yes, I trust this repository and my home folder

 enter to confirm · esc to cancel
SCREEN
tmux -L "$SERVER" respawn-pane -k -t "$TEST_PANE" "cat '$WORK/question'; exec sleep 60"
screen() { tmux -L "$SERVER" capture-pane -p -t "$TEST_PANE"; }
deadline=$((SECONDS + 5))
until screen | grep -q 'enter to confirm'; do ((SECONDS < deadline)) || fail 'question not shown'; sleep 0.05; done
screen >"$WORK/before"

invoke doctor --as "$RECEIVER"; expect_rc 65
has "$WORK/err" 'waiting for an answer on its screen'
! grep -q DOCTOR-OK "$WORK/out" || fail 'doctor called a window with an open question ready'
pass 'doctor reports a window that waits at a startup question'

invoke call "$RECEIVER" 'Read the release notes.' --timeout 1 --every 1
[[ "$RC" != 0 ]] || fail 'the call claimed success'
has "$WORK/err" 'waiting for an answer on its screen'
! grep -q 'someone is typing' "$WORK/err" || fail 'the call reported a person typing'
screen | cmp - "$WORK/before" || fail 'the call typed into the question'
pass 'call names the open question and types nothing'
