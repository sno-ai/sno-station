#!/usr/bin/env bash
# Reach inside a Gemini conversation.
# - `sno reach gemini-hook prompt` gives the seat named by SNO_REACH_ADDR its Reach reminder: as an
#   injected system step for the Antigravity CLI (PreInvocation, only at invocationNum 0, and only
#   when it differs from the reminder this conversation already holds), as additionalContext for
#   the Gemini CLI (BeforeAgent); `{}` for a conversation that is not a seat. Hook inputs are the
#   payload shapes measured on agy 1.5.20 (2026-12-01) and Gemini CLI 0.71.1 (2026-11-30).
# - A seat registered from inside either runtime is a gemini seat, also when the conversation
#   inherited a Claude Code conversation's CLAUDE_PID: the nearest agent process decides.
#   The runtimes are fakes with the real process shapes: agy a program named agy, the Gemini CLI
#   node with `.../bin/gemini` in argv.
set -Eeuo pipefail
# shellcheck source=../test-lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../test-lib.sh"
python3 - "$REACH" "$WORK" <<'PY'
import json, os, pathlib, shutil, subprocess, sys, time
reach, work = sys.argv[1], pathlib.Path(sys.argv[2])
host = subprocess.check_output(['hostname'], text=True).strip()
base = {k: v for k, v in os.environ.items() if not k.startswith(('SNO_REACH_', 'ANTIGRAVITY_', 'GEMINI_', 'CLAUDE', 'CURSOR_'))}
base |= {'HOME': str(work / 'home'), 'SNO_REACH_ROOT': str(work / 'state'), 'SNO_PROFILE_DIR': str(work / 'profile')}
seat, sender = f'executor.gemini@{host}', f'pl.sender@{host}'
conversation = '9408b825-65ba-48fc-831c-8ca61fb6dbb0'
def run(args, env=base, stdin=None):
    return subprocess.run([reach, *args], env=env, input=stdin, capture_output=True, text=True, timeout=30)
def agy_input(invocation, conversation_id=conversation):
    return json.dumps({"artifactDirectoryPath": f"/home/u/.gemini/antigravity-cli/brain/{conversation_id}",
        "conversationId": conversation_id, "cwd": "/work/proj", "hookEventName": "PreInvocation", "initialNumSteps": 1,
        "invocationNum": invocation, "lastUserInput": "Review the README.", "modelName": "gemini-4-hydrogen-high",
        "transcriptPath": f"/home/u/.gemini/antigravity-cli/brain/{conversation_id}/.system_generated/logs/transcript_full.jsonl",
        "workspacePaths": ["/work/proj"]})
gemini_input = json.dumps({"session_id": "56119ee2-2770-4b7a-8916-c9c02f3291f1",
    "transcript_path": "/home/u/.gemini/tmp/proj/chats/session-2026-11-30T08-01-56119ee2.jsonl", "cwd": "/work/proj",
    "hook_event_name": "BeforeAgent", "timestamp": "2026-11-30T08:01:27.499Z", "prompt": "Review the README."})
def hook(stdin, env):
    result = run(['gemini-hook', 'prompt'], env=env, stdin=stdin)
    assert result.returncode == 0, (result.returncode, result.stderr)
    return json.loads(result.stdout)
def card(number):
    return '\n'.join([f'From: Sender <{sender}>', f'To: {seat}', f'Subject: [QUESTION] review {number}',
        'Date: ' + time.strftime('%a, %d %b %Y %H:%M:%S +0000', time.gmtime()), f'Message-ID: <gemini-hook-{number}@{host}>',
        f'X-Work: gemini-hook-{number}', 'X-Type: question', '', f'Review part {number}.', ''])
for address, name in ((seat, 'Gemini'), (sender, 'Sender')):
    subprocess.run([reach, 'init', '--as', address, '--name', name], env=base, check=True, capture_output=True, timeout=10)
seat_env = base | {'SNO_REACH_ADDR': seat}
# Cards are delivered only to a registered seat; --no-ring keeps the terminal itself out of the test.
registered = run(['register', '--as', seat, '--channel', 'terminal', '--handle', 'relay:/tmp/gemini-seat'])
assert registered.returncode == 0, registered.stderr

assert hook(agy_input(0), base) == {} and hook(gemini_input, base) == {}
print('PASS: a conversation that is not a seat gets {} from both runtimes', flush=True)

# A question card the seat has seen but not accepted is what the reminder is about.
sent = run(['send', '--as', sender, '--no-ring'], stdin=card(1))
assert sent.returncode == 0, sent.stderr
assert run(['inbox', '--as', seat]).returncode == 0
answer = hook(agy_input(0), seat_env)
steps = answer['injectSteps']
assert len(steps) == 1 and f'<gemini-hook-1@{host}> is seen but not accepted' in steps[0]['systemMessage']['systemMessage'], answer
print('PASS: agy gets the reminder as one injected systemMessage step at invocationNum 0', flush=True)
assert hook(agy_input(1), seat_env) == {}
print('PASS: agy gets nothing at a later model call of the same message', flush=True)
assert hook(agy_input(0), seat_env) == {}
print('PASS: agy gets nothing when its conversation already holds the same reminder', flush=True)
assert run(['send', '--as', sender, '--no-ring'], stdin=card(2)).returncode == 0
assert run(['inbox', '--as', seat]).returncode == 0
text = hook(agy_input(0), seat_env)['injectSteps'][0]['systemMessage']['systemMessage']
assert f'<gemini-hook-1@{host}>' in text and f'<gemini-hook-2@{host}>' in text, text
print('PASS: agy gets the reminder again once it changes', flush=True)
fresh = hook(agy_input(0, 'e95035e6-0000-4000-8000-000000000001'), seat_env)
assert f'<gemini-hook-2@{host}>' in fresh['injectSteps'][0]['systemMessage']['systemMessage'], fresh
print('PASS: a new agy conversation of the seat (after /clear) gets the reminder', flush=True)
answer = hook(gemini_input, seat_env)
assert answer['hookSpecificOutput']['hookEventName'] == 'BeforeAgent', answer
assert f'<gemini-hook-2@{host}> is seen but not accepted' in answer['hookSpecificOutput']['additionalContext'], answer
print('PASS: the Gemini CLI gets the reminder as BeforeAgent additionalContext on every prompt', flush=True)
assert hook(gemini_input, seat_env | {'SNO_REACH_ROOT': str(work / 'missing')}) == {}
print('PASS: a seat address without a mailbox gets {}', flush=True)

# Identity: register from a shell command the runtime runs. CLAUDE_PID names the test itself, as
# a Gemini started from a Claude Code conversation inherits it.
fakes = work / 'fakes'; (fakes / 'bin').mkdir(parents=True)
(fakes / 'agy').write_text('#!/bin/bash\n"$@"\n')
# `; exit` keeps bash -c from replacing itself with the command, so the CLI stays its parent. The real
# CLI is node renamed MainThread, so the fake runs bash through a link of that name.
(fakes / 'MainThread').symlink_to(shutil.which('bash'))
(fakes / 'bin/gemini').write_text(f'#!/bin/bash\nexec -a node {fakes / "MainThread"} -c \'"$@"; exit $?\' "$0" "$@"\n')
for path in (fakes / 'agy', fakes / 'bin/gemini'): path.chmod(0o755)
for runtime, launcher in (('agy', fakes / 'agy'), ('gemini', fakes / 'bin/gemini')):
    address = f'executor.who-{runtime}@{host}'
    subprocess.run([reach, 'init', '--as', address, '--name', runtime], env=base, check=True, capture_output=True, timeout=10)
    result = subprocess.run([str(launcher), reach, 'register', '--as', address, '--channel', 'terminal', '--handle', f'relay:/tmp/{runtime}'],
                            env=base | {'CLAUDE_PID': str(os.getpid()), 'CLAUDECODE': '1'}, capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    harness = json.loads((work / 'state' / address / 'reachable.json').read_text())['harness']
    assert harness == 'gemini', (runtime, harness)
    print(f'PASS: a seat registered from inside {runtime} is a gemini seat although CLAUDE_PID is inherited', flush=True)
PY
