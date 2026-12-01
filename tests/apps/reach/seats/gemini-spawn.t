#!/usr/bin/env bash
# `sno reach spawn gemini --model M` launches the Antigravity CLI (agy) in tmux, or the Gemini CLI
# where agy is not installed. call verifies the reply from the transcript that Gemini's hooks
# recorded for the seat, and ring finds the executor live and submits with Enter.
# Both CLIs are fakes with the real process shapes: agy is a native program named agy (a
# `#!/bin/bash` script, so its process name is agy); the Gemini CLI runs as node with
# `.../@google/gemini-cli/bundle/gemini.js` in argv and another process name. Each writes the
# conversation record Sno's SessionStart hook keeps and its own transcript rows (agy steps from
# the 2026-12-01 probe, Gemini CLI messages from the 2026-11-30 probe); no model is called.
set -Eeuo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
public="${REACH_UNDER_TEST:-$here/../../../../apps/reach/bin/sno-reach}"
python3 - "$public" <<'PY'
import atexit, json, os, pathlib, shutil, subprocess, sys, tempfile, time
reach = sys.argv[1]
proof = pathlib.Path(tempfile.mkdtemp(prefix='reach-gemini-spawn.'))
print('evidence:', proof, flush=True)
host = subprocess.check_output(['hostname'], text=True).strip()
real_tmux = shutil.which('tmux')
common = proof / 'common'; common.mkdir()
(common / 'tmux').write_text('#!/usr/bin/env python3\n' +
    'import json,subprocess,sys\n' +
    f'with open({str(proof / "tmux-commands.jsonl")!r}, "a") as log: log.write(json.dumps(sys.argv[1:])+"\\n")\n' +
    f'sys.exit(subprocess.call([{real_tmux!r}]+sys.argv[1:]))\n')
(common / 'tmux').chmod(0o755)

# One fake for both runtimes: RUNTIME picks the transcript format. It records argv, writes the
# conversation record for its seat and a foreign one, then answers each typed line that carries a
# receipt. A tool result that echoes the receipt and the user's own row must not count as the reply.
impl = proof / 'fake_gemini.py'
impl.write_text('''import json,os,pathlib,re,subprocess,sys,uuid
runtime=os.environ['RUNTIME']
subprocess.run(['stty','-echo'],check=True)
profile=pathlib.Path(os.environ['SNO_PROFILE_DIR'])/'gemini/conversations'; profile.mkdir(parents=True,exist_ok=True)
def conversation(seat):
    cid=str(uuid.uuid4())
    if runtime=='agy': path=pathlib.Path.home()/'.gemini/antigravity-cli/brain'/cid/'.system_generated/logs/transcript.jsonl'
    else: path=pathlib.Path.home()/'.gemini/tmp/proof/chats'/('session-'+cid[:8]+'.jsonl')
    path.parent.mkdir(parents=True,exist_ok=True); path.touch()
    (profile/(cid+'.json')).write_text(json.dumps({'conversation_id':cid,'runtime':runtime,'project':os.getcwd(),'cwd':os.getcwd(),
        'model':'gemini-4-hydrogen-high','transcript_path':str(path),'agent_pid':os.getppid(),'reach_addr':seat,
        'first_seen':'2026-12-01T03:20:00.000Z','last_event':'2026-12-01T03:21:00.000Z','ended_at':None}))
    return path
def row(path,value):
    with path.open('a') as f:f.write(json.dumps(value)+'\\n')
mine=conversation(os.environ['SNO_REACH_ADDR']); other=conversation('executor.other@elsewhere')
pathlib.Path(os.environ['FAKE_ARGV']).write_text(json.dumps(sys.argv[1:]))
print('READY fake '+runtime+' (not a live model)',flush=True)
step=0
for line in sys.stdin:
    m=re.search(r'REACH-RECEIPT-[0-9]+-[0-9]+-[0-9]+',line)
    if not m:continue
    answer=os.environ['ANSWER']
    if runtime=='agy':
        rows=[{'type':'USER_INPUT','source':'USER_EXPLICIT','content':'<USER_REQUEST>\\n'+line.strip()+'\\n</USER_REQUEST>'},
              {'type':'PLANNER_RESPONSE','source':'MODEL','tool_calls':[{'name':'run_command'}]},
              {'type':'GENERIC','source':'MODEL','content':'Command output:\\n'+m.group()+'\\nTOOL-OUTPUT'},
              {'type':'PLANNER_RESPONSE','source':'MODEL','content':m.group()+'\\n'+answer}]
        for r in rows: step+=1; row(mine,dict(r,step_index=step,status='DONE',created_at='2026-12-01T05:31:06Z'))
        row(other,{'step_index':1,'type':'PLANNER_RESPONSE','source':'MODEL','content':m.group()+'\\nUnrelated chat output.'})
    else:
        row(mine,{'id':'u1','type':'user','content':[{'text':line.strip()}]})
        # Gemini CLI writes a reply record empty first and repeats it with the same id as it fills.
        row(mine,{'id':'g1','type':'gemini','content':''})
        row(mine,{'$set':{'lastUpdated':'2026-12-01T05:31:07.000Z'}})
        row(mine,{'id':'g1','type':'gemini','content':m.group()+'\\n'+answer})
        row(other,{'id':'x1','type':'gemini','content':m.group()+'\\nUnrelated chat output.'})
''')

log_path = proof / 'tmux-commands.jsonl'

def scenario(runtime, model, expected_argv, answer):
    case = proof / runtime; commands = case / 'bin'; commands.mkdir(parents=True)
    if runtime == 'agy':
        (commands / 'agy').write_text(f'#!/bin/bash\npython3 {impl} "$@"\n')
        (commands / 'agy').chmod(0o755)
    else:
        bundle = case / 'lib/node_modules/@google/gemini-cli/bundle/gemini.js'; bundle.parent.mkdir(parents=True)
        shutil.copy(impl, bundle)
        (commands / 'gemini').write_text(f'#!/bin/bash\nexec -a node python3 {bundle} "$@"\n')
        (commands / 'gemini').chmod(0o755)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('SNO_REACH_', 'ANTIGRAVITY_', 'GEMINI_', 'CLAUDE'))}
    # PATH holds only the fake runtime under test, so the Gemini CLI case has no agy.
    # tmux runs the seat through the login shell; bash and an empty home keep startup files from
    # putting the real agy or gemini ahead of the fake.
    env |= {'SHELL': '/bin/bash', 'HOME': str(case / 'home'), 'SNO_REACH_ROOT': str(case / 'state'), 'SNO_PROFILE_DIR': str(case / 'profile'),
            'FAKE_ARGV': str(case / 'argv.json'), 'RUNTIME': runtime, 'ANSWER': answer,
            'PATH': f'{commands}:{common}:' + ':'.join(p for p in os.environ['PATH'].split(':')
                                                        if not os.path.exists(os.path.join(p, 'agy')))}
    (case / 'home').mkdir()
    # Each case has its own tmux server, started with the case's PATH: a pane resolves the runtime
    # from the server's environment, and only the fake may answer.
    tmux = ['tmux', '-L', f'reach-gemini-spawn-{runtime}-{os.getpid()}']
    subprocess.run(tmux + ['-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', 'cat'], env=env, check=True, timeout=5)
    atexit.register(lambda: subprocess.run(tmux + ['kill-server'], capture_output=True, timeout=5))
    env['TMUX'] = subprocess.check_output(tmux + ['display-message', '-p', '#{socket_path},#{pid},0'], env=env, text=True).strip()
    seat = f'executor.{runtime}@{host}'
    subprocess.run([reach, 'init', '--as', seat, '--name', runtime], env=env, check=True, capture_output=True, timeout=10)
    spawn = subprocess.run([reach, 'spawn', 'gemini', '--as', seat, '--cwd', str(case), '--window', '--model', model],
                           env=env, capture_output=True, text=True, timeout=20)
    assert spawn.returncode == 0, spawn.stderr
    state = case / 'state' / seat
    end = time.monotonic() + 5
    while time.monotonic() < end and not (case / 'argv.json').exists(): time.sleep(.05)
    argv = json.loads((case / 'argv.json').read_text())
    assert argv[:-1] == expected_argv(case) and argv[-1].startswith(f'You are the seat {seat}.'), argv
    assert json.loads((state / 'seat.json').read_text())['runtime'] == runtime
    assert json.loads((state / 'reachable.json').read_text())['harness'] == 'gemini'
    transcript = json.loads((state / 'transcript.json').read_text())
    assert transcript['transcript'] == 'gemini-conversation' and transcript['runtime'] == runtime, transcript
    print(f'PASS: spawn gemini runs {runtime} with {argv[:-1]} and the startup context; seat runtime {runtime}, harness gemini', flush=True)

    result = subprocess.run([reach, 'call', seat, 'Reply from the Gemini seat.', '--expect', f'^{answer}$', '--timeout', '5', '--every', '1'],
                            env=env, capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stdout + result.stderr
    # The fake prints nothing but its READY line, so only the transcript can hold the answer; the
    # tool result and the other conversation's reply carry the same receipt and must be left out.
    assert result.stdout.strip() == answer, result.stdout
    print(f'PASS: call verifies the {runtime} reply from the transcript its conversation record names', flush=True)

    offset = len(log_path.read_text().splitlines())
    result = subprocess.run([reach, 'ring', seat], env=env, capture_output=True, text=True, timeout=60)
    assert result.stdout.strip() == 'rang-unverified', (result.stdout, result.stderr)
    sent = [json.loads(line) for line in log_path.read_text().splitlines()[offset:]]
    submits = [args[-1] for args in sent if args and args[0] == 'send-keys' and args[-1] in ('Enter', 'C-m')]
    assert submits == ['Enter'], submits
    print(f'PASS: ring finds the {runtime} executor live and submits once with Enter after the text', flush=True)

scenario('agy', 'gemini-4-hydrogen-high', lambda case: ['--dangerously-skip-permissions', '--settings',
         json.dumps({'trustedWorkspaces': [str(case)]}, separators=(',', ':')), '--model', 'gemini-4-hydrogen-high', '-i'], 'AGY-ANSWER')
# A model alias without the gemini- prefix: nothing in argv but the CLI's own path can show the runtime.
scenario('gemini', 'flash', lambda case: ['--skip-trust', '--approval-mode', 'yolo', '--model', 'flash', '-i'], 'GEMINI-CLI-ANSWER')
PY
