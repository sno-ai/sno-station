#!/usr/bin/env bash
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/../test-lib.sh"

export HOME="$TEST_HOME" SHELL=/bin/bash GROK_HOME="$WORK/grok home" GROK_FIXTURE="$WORK" SNO_PROFILE_DIR="$WORK/profile"
export SNO_REACH_RING_LOG="$WORK/rings.jsonl"
unset SNO_REACH_HARNESS ORCA_TAB_ID
cat >"$WORK/test-bin/grok" <<'SH'
#!/bin/bash
GROK_PID=$$ python3 "$GROK_FIXTURE/grok.py" "$@"
SH
chmod +x "$WORK/test-bin/grok"
cat >"$WORK/grok.py" <<'PY'
import json, os, pathlib, re, subprocess, sys

work = pathlib.Path(os.environ['GROK_FIXTURE'])
home = pathlib.Path(os.environ['GROK_HOME'])
pid = int(os.environ.get('GROK_PID', '0'))
subprocess.run(['stty', '-echo'], check=True)


def conversation(session_id, owner, opened_at):
    folder = home / 'agent-host/projects/a-slug-not-derived-from-cwd/agent-transcripts' / session_id
    folder.mkdir(parents=True)
    transcript = folder / (session_id + '.jsonl')
    transcript.touch()
    return transcript, dict(session_id=session_id, pid=owner, pid_start=123, cwd=os.getcwd(), opened_at=opened_at)


(work / 'argv.json').write_text(json.dumps(sys.argv[1:]))
print('READY fake Grok' if pid else 'READY screen actor', flush=True)


def text(body):
    return dict(type='text', text=body)


def row(role, *content):
    return dict(role=role, message=dict(content=content))


def append(path, *rows):
    with path.open('a') as output:
        output.writelines(json.dumps(value) + '\n' for value in rows)


active = home / 'active_sessions.json'
for line in sys.stdin:
    if receipt := re.search(r'REACH-RECEIPT-[0-9]+-[0-9]+-[0-9]+', line):
        stamp = receipt.group()
        if not pid:
            print(stamp + '\nGROK-SCREEN-ANSWER', flush=True)
            continue
        first_call = not active.exists()
        if first_call:
            current, current_record = conversation('614d59f2-2bc1-4728-a4db-1d6bf31848ed', pid, '2026-12-10T05:53:16.894518912Z')
            old, old_record = conversation('5afcff78-9dd4-4bf0-82dd-77fb1c35fc36', pid, '2026-12-10T05:50:38.296777301Z')
            foreign, foreign_record = conversation('c99b6056-38d1-4f50-aecb-db6a6f763cf1', 1, '2026-12-10T05:54:00.000000001Z')
        append(old, row('assistant', text(stamp + '\nOLD-SESSION')))
        append(foreign, row('assistant', text(stamp + '\nFOREIGN-SESSION')))
        next_turn = () if first_call else (row('user', text('Another turn')), row('assistant', text('UNRELATED-ANSWER')))
        append(current, row('user', text(line)), row('assistant', text(stamp + '\nGROK-FIRST-ANSWER')),
               row('assistant', text('GROK-TRANSCRIPT-ANSWER')),
               row('assistant', dict(type='tool_use', id='tool-1', name='example', input={})),
               *next_turn)
        if first_call:
            pending = active.with_suffix('.next')
            pending.write_text(json.dumps([current_record, foreign_record, old_record]))
            pending.replace(active)
    elif line.startswith('REACH-RING '):
        print('GROK-RING-RECEIVED', flush=True)
PY

tmux -L "$SERVER" -f /dev/null new-session -d -s proof cat
TEST_TMUX="$(tmux -L "$SERVER" display-message -p '#{socket_path},#{pid},0')"
seat="executor.grok@$HOST"
initialize "$seat" Grok
reach spawn grok --as "$seat" --cwd "$WORK" --window
pane="$(jq -r '.identity.value' "$STATE/$seat/reachable.json")"
deadline=$((SECONDS + 5))
until tmux -L "$SERVER" capture-pane -pt "$pane" | grep -q 'READY fake Grok'; do
    ((SECONDS < deadline)) || fail 'Grok did not start in the registered tmux pane'
    sleep 0.05
done
jq -e --arg prompt "You are the seat $seat." 'length == 3 and .[0:2] == ["--trust","--always-approve"] and
    (.[2] | startswith($prompt))' "$WORK/argv.json" >/dev/null || fail 'Grok did not receive the flags and startup prompt'
jq -e '.harness == "grok" and .channel == "tmux" and .identity.kind == "tmux-pane"' \
    "$STATE/$seat/reachable.json" >/dev/null || fail 'spawn did not register a Grok tmux seat'
pass 'spawn starts Grok with the trust flags and startup prompt and registers its pane'

REACH="$APP/lib/reach-call" invoke --terminal "$seat" --text 'Reply after registering the session.' --timeout 6 --every 1
expect_rc 0
jq -e '.reason == "transcript-matched" and (.output | contains("GROK-TRANSCRIPT-ANSWER"))' "$WORK/out" >/dev/null ||
    fail "call returned '$(<"$WORK/out")'"
pass 'call verifies through the transcript created after the first send'

invoke call "$seat" 'Reply from the Grok transcript.' --expect '^GROK-FIRST-ANSWER$' --timeout 6 --every 1
expect_rc 0
[[ "$(<"$WORK/out")" == $'GROK-FIRST-ANSWER\nGROK-TRANSCRIPT-ANSWER' ]] || fail "call returned '$(<"$WORK/out")'"
pass 'call matches the first assistant message and returns text from just this turn and session'

invoke ring "$seat"
expect_rc 0
[[ "$(<"$WORK/out")" == rang-unverified ]] || fail "ring returned '$(<"$WORK/out")'"
deadline=$((SECONDS + 5))
until tmux -L "$SERVER" capture-pane -pt "$pane" | grep -q 'GROK-RING-RECEIVED'; do
    ((SECONDS < deadline)) || fail 'Grok did not receive a submitted ring'
    sleep 0.05
done
pass 'ring submits the wake text to the running Grok pane'

initialize "$SENDER" Sender
mkdir -p "$SNO_PROFILE_DIR/station/agents"
jq -nc --arg seat "$seat" --arg at "$(date -u +%FT%TZ)" \
    '{event:"stop",harness:"grok",sessionId:"614d59f2-2bc1-4728-a4db-1d6bf31848ed",at:$at,reachAddress:$seat,input:{}}' \
    >"$SNO_PROFILE_DIR/station/agents/grok.jsonl"
invoke rewake
expect_rc 0
id="rewake-grok@$HOST"
card "$id" "$SENDER" "$seat" decision grok-rewake | reach send --as "$SENDER" --no-ring
before="$(tmux -L "$SERVER" capture-pane -pt "$pane" | grep -Fc GROK-RING-RECEIVED)"
invoke rewake
expect_rc 0
jq -se --arg id "<$id>" 'any(.[]; .msg_id == $id and .outcome == "rang-unverified")' "$SNO_REACH_RING_LOG" >/dev/null ||
    fail 'rewake did not ring for the waiting card'
deadline=$((SECONDS + 5))
until (( $(tmux -L "$SERVER" capture-pane -pt "$pane" | grep -Fc GROK-RING-RECEIVED) > before )); do
    ((SECONDS < deadline)) || fail 'rewake did not deliver the waiting card to the Grok process'
    sleep 0.05
done
pass 'rewake recognizes the live Grok pane from its real process name'

# macOS ps prints the command name as the program's full path.
mkdir "$WORK/macps"
real_ps="$(command -v ps)"
cat >"$WORK/macps/ps" <<SH
#!/bin/bash
"$real_ps" "\$@" | awk '\$3 == "grok" { \$3 = "/Users/dev/.grok/bin/grok" } 1'
SH
chmod +x "$WORK/macps/ps"
id="rewake-grok-macos@$HOST"
card "$id" "$SENDER" "$seat" decision grok-rewake-macos | reach send --as "$SENDER" --no-ring
before="$(tmux -L "$SERVER" capture-pane -pt "$pane" | grep -Fc GROK-RING-RECEIVED)"
PATH="$WORK/macps:$PATH" invoke rewake
expect_rc 0
jq -se --arg id "<$id>" 'any(.[]; .msg_id == $id and .outcome == "rang-unverified")' "$SNO_REACH_RING_LOG" >/dev/null ||
    fail 'rewake did not ring when ps prints the full program path'
pass 'rewake recognizes a live Grok whose command name is a full path'

tmux -L "$SERVER" respawn-pane -k -t "$pane" python3 "$WORK/grok.py"
deadline=$((SECONDS + 5))
until tmux -L "$SERVER" capture-pane -pt "$pane" | grep -q 'READY screen actor'; do
    ((SECONDS < deadline)) || fail 'screen actor did not start in the registered tmux pane'
    sleep 0.05
done
invoke call "$seat" 'Reply on the screen.' --timeout 6 --every 1
expect_rc 0
has "$WORK/out" GROK-SCREEN-ANSWER
has "$WORK/err" 'no Grok transcript found for pane'
pass 'call explains when it verifies on the screen because there is no Grok process'
