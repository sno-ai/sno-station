#!/usr/bin/env bash
# `sno reach call` to a Gemini CLI seat that join-talk registered (a tmux pane, no transcript
# record) reads the reply from the screen. The Gemini CLI echoes a sent message after an ASCII
# "> " and wraps it, so a wrapped echo line can start with the delivery receipt; its own reply
# starts with "✦ ". The echo must not count as the reply: call waits for the real one.
# The CLI is a fake that paints exactly that screen; no model is called.
set -Eeuo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
public="${REACH_UNDER_TEST:-$here/../../../../apps/reach/bin/sno-reach}"
python3 - "$public" <<'PY'
import atexit, os, pathlib, re, subprocess, sys, tempfile, time
reach = sys.argv[1]
proof = pathlib.Path(tempfile.mkdtemp(prefix='reach-gemini-call-screen.'))
print('evidence:', proof, flush=True)
host = subprocess.check_output(['hostname'], text=True).strip()
fake = proof / 'bin/gemini'; fake.parent.mkdir()
fake.write_text('''#!/usr/bin/env python3
import re,subprocess,sys,time
subprocess.run(['stty','-echo'],check=True)
print(' >   Type your message or @path/to/file',flush=True)
for line in sys.stdin:
    m=re.search(r'REACH-RECEIPT-[0-9]+-[0-9]+-[0-9]+',line)
    if not m:continue
    # The echo, wrapped so its second line starts with the receipt.
    before,after=line.strip().split(m.group(),1)
    print(' > '+before.strip(),flush=True)
    print('   '+m.group()+after,flush=True)
    time.sleep(3)
    print('',flush=True)
    print(' \\u2726 '+m.group(),flush=True)
    print('   GEMINI-SCREEN-ANSWER',flush=True)
    print('',flush=True)
    print(' >   Type your message or @path/to/file',flush=True)
''')
fake.chmod(0o755)
env = {k: v for k, v in os.environ.items() if not k.startswith(('SNO_REACH_', 'TMUX', 'CLAUDE'))}
env |= {'HOME': str(proof / 'home'), 'SHELL': '/bin/bash', 'SNO_REACH_ROOT': str(proof / 'state'), 'LANG': 'C.UTF-8'}
(proof / 'home').mkdir()
tmux = ['tmux', '-L', f'reach-gemini-call-screen-{os.getpid()}']
subprocess.run(tmux + ['-f', '/dev/null', 'new-session', '-d', '-x', '200', '-y', '50', '-s', 'seat', str(fake)], env=env, check=True, timeout=5)
atexit.register(lambda: subprocess.run(tmux + ['kill-server'], capture_output=True, timeout=5))
env['TMUX'] = subprocess.check_output(tmux + ['display-message', '-p', '#{socket_path},#{pid},0'], env=env, text=True).strip()
pane = subprocess.check_output(tmux + ['display-message', '-p', '-t', 'seat', '#{pane_id}'], env=env, text=True).strip()
seat = f'executor.gemini@{host}'
subprocess.run([reach, 'init', '--as', seat, '--name', 'Gemini'], env=env, check=True, capture_output=True, timeout=10)
subprocess.run([reach, 'register', '--as', seat, '--channel', 'tmux', '--handle', pane], env=env | {'SNO_REACH_HARNESS': 'gemini'},
               check=True, capture_output=True, timeout=10)
started = time.monotonic()
result = subprocess.run([reach, 'call', seat, 'Reply with the answer word.', '--timeout', '20', '--every', '1'],
                        env=env, capture_output=True, text=True, timeout=40)
took = time.monotonic() - started
assert result.returncode == 0, (result.returncode, result.stdout, result.stderr)
assert 'GEMINI-SCREEN-ANSWER' in result.stdout, (took, result.stdout, result.stderr)
assert 'Then do this' not in result.stdout, ('the echo was taken as the reply', result.stdout)
print(f'PASS: call skips the wrapped "> " echo and returns the "✦" reply after {took:.1f}s', flush=True)
PY
