#!/usr/bin/env bash
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/../test-lib.sh"

export HOME="$TEST_HOME" SHELL=/bin/bash OPENCODE_FIXTURE="$WORK"
unset SNO_REACH_HARNESS ORCA_TAB_ID
cat >"$WORK/test-bin/opencode" <<'SH'
#!/bin/bash
python3 "$OPENCODE_FIXTURE/opencode.py" "$@"
SH
chmod +x "$WORK/test-bin/opencode"
cat >"$WORK/opencode.py" <<'PY'
import json
import os
import pathlib
import re
import subprocess
import sys

work = pathlib.Path(os.environ['OPENCODE_FIXTURE'])
args = sys.argv[1:]
if args[:3] == ['api', 'POST', '/api/session']:
    data = json.loads(args[4])
    (work / 'create.json').write_text(json.dumps(data))
    print(json.dumps({'data': data}))
    sys.exit()
if args[:2] == ['api', 'GET']:
    assert args == ['api', 'GET', '/api/session/' + (work / 'session').read_text() + '/message']
    if (work / 'offline').exists():
        sys.exit(1)
    print((work / 'messages.json').read_text())
    if (work / 'finished.json').exists():
        (work / 'finished.json').replace(work / 'messages.json')
    sys.exit()
if args[:2] == ['api', 'POST']:
    assert args[2] == '/api/session/' + (work / 'session').read_text() + '/prompt'
    (work / 'wake.json').write_text(args[4])
    print('{"data":{"id":"msg_wake","delivery":"steer"}}')
    sys.exit()

subprocess.run(['stty', '-echo'], check=True)
(work / 'argv.json').write_text(json.dumps(args))
if '--session' in args:
    (work / 'session').write_text(args[args.index('--session') + 1])


def assistant(text):
    return {'type': 'assistant', 'content': [{'type': 'text', 'text': text}]}


def messages(*rows, name='messages.json'):
    pending = work / 'messages.next'
    pending.write_text(json.dumps({'data': rows, 'cursor': None}))
    pending.replace(work / name)


idle = {'type': 'idle', 'outcome': 'succeeded'}
messages(idle, assistant('OLD-ANSWER'))
print('READY fake OpenCode', flush=True)
if '--prompt' in args:
    startup = args[args.index('--prompt') + 1]
    print(startup, flush=True)
    if sys.stdin.readline() == '\n':
        (work / 'startup-submitted').write_text(startup)
for line in sys.stdin:
    if receipt := re.search(r'REACH-RECEIPT-[0-9]+-[0-9]+-[0-9]+', line):
        if (work / 'offline').exists():
            print(receipt.group() + '\nOPENCODE-SCREEN-ANSWER', flush=True)
            continue
        user = {'type': 'user', 'text': line}
        messages(assistant('EARLY-NOT-FINAL'), user)
        messages(idle, assistant('UNRELATED-ANSWER'), {'type': 'user', 'text': 'Another turn'},
                 idle, assistant('OPENCODE-API-ANSWER'),
                 {'type': 'assistant', 'content': [{'type': 'tool', 'name': 'shell'}]},
                 assistant(receipt.group() + '\nOPENCODE-FIRST-ANSWER'),
                 assistant('我先读一下收件箱。'),
                 user, idle, assistant('OLD-ANSWER'), name='finished.json')
    elif line.startswith('REACH-RING '):
        print('OPENCODE-RING-RECEIVED', flush=True)
PY

tmux -L "$SERVER" -f /dev/null new-session -d -s proof cat
# shellcheck disable=SC2034 # The shared reach() wrapper passes TEST_TMUX to Reach.
TEST_TMUX="$(tmux -L "$SERVER" display-message -p '#{socket_path},#{pid},0')"
seat="executor.opencode@$HOST"
initialize "$seat" OpenCode
reach spawn opencode --as "$seat" --cwd "$WORK" --model openai/gpt-6.1-sol
pane="$(jq -r '.identity.value' "$STATE/$seat/reachable.json")"
deadline=$((SECONDS + 5))
until [[ -f "$WORK/startup-submitted" ]]; do
    ((SECONDS < deadline)) || fail 'OpenCode did not submit the first prompt in the registered pane'
    sleep 0.05
done
jq -e --arg start "You are the seat $seat." '.[0:2] == ["--auto","--session"] and
    (.[2] | startswith("ses_")) and .[3] == "--prompt" and (.[4] | startswith($start))' "$WORK/argv.json" >/dev/null ||
    fail 'OpenCode did not receive an explicit session and first prompt'
jq -e --arg id "$(<"$WORK/session")" --arg cwd "$WORK" '.id == $id and .location.directory == $cwd and
    .model == {providerID:"openai",id:"gpt-6.1-sol"}' "$WORK/create.json" >/dev/null ||
    fail 'the selected model did not reach the window session'
pass 'spawn starts a tmux window with a chosen session, first prompt, and requested model'

invoke call "$seat" 'Reply from the OpenCode session.' --expect '^OPENCODE-FIRST-ANSWER$' --timeout 6 --every 1
expect_rc 0
[[ "$(<"$WORK/out")" == $'OPENCODE-FIRST-ANSWER\nOPENCODE-API-ANSWER' ]] || fail "call returned '$(<"$WORK/out")'"
pass 'call matches the first assistant message and returns all assistant text from the receipt turn'

touch "$WORK/offline"
invoke call "$seat" 'Reply on the screen.' --timeout 6 --every 1
expect_rc 0
has "$WORK/out" OPENCODE-SCREEN-ANSWER
pass 'call can still verify the reply when the OpenCode API is unavailable'

invoke ring "$seat"
expect_rc 0
[[ "$(<"$WORK/out")" == rang-unverified ]] || fail "ring returned '$(<"$WORK/out")'"
deadline=$((SECONDS + 5))
until tmux -L "$SERVER" capture-pane -pt "$pane" | grep -q OPENCODE-RING-RECEIVED; do
    ((SECONDS < deadline)) || fail 'OpenCode did not receive a submitted ring'
    sleep 0.05
done
pass 'ring submits the wake text to the OpenCode window'

initialize "$SENDER" Sender
reach rewake
live_id="live-opencode@$HOST"
card "$live_id" "$SENDER" "$seat" decision opencode-live | reach send --as "$SENDER" --no-ring
invoke rewake
expect_rc 0
deadline=$((SECONDS + 5))
until (( $(tmux -L "$SERVER" capture-pane -pt "$pane" | grep -Fc OPENCODE-RING-RECEIVED) == 2 )); do
    ((SECONDS < deadline)) || fail 'rewake did not submit a ring to the live OpenCode window'
    sleep 0.05
done
[[ ! -e "$WORK/wake.json" ]] || fail 'rewake used the API while the OpenCode window was alive'
pass 'rewake still uses tmux while the OpenCode window is alive'

tmux -L "$SERVER" kill-pane -t "$pane"
id="rewake-opencode@$HOST"
card "$id" "$SENDER" "$seat" decision opencode-rewake | reach send --as "$SENDER" --no-ring
invoke rewake
expect_rc 0
jq -e --arg seat "$seat" '.text | startswith("REACH-RING ") and contains($seat)' "$WORK/wake.json" >/dev/null ||
    fail 'rewake did not submit a prompt to the closed window session'
pass 'rewake sends a prompt to the registered OpenCode session after its window closes'
