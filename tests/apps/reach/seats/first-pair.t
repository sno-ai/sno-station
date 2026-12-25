#!/usr/bin/env bash
# Process actors test composition and real Maildir assignment, not agent judgment.
set -Eeuo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
python3 - "$here/../../../../apps/reach" "$@" <<'PY'
import atexit, json, os, pathlib, re, subprocess, sys, tempfile, time
app=pathlib.Path(sys.argv[1]).resolve(); temporary=tempfile.TemporaryDirectory(prefix='reach-first-pair.');proof=pathlib.Path(temporary.name)
commands=proof/'commands';commands.mkdir(); real_tmux=subprocess.check_output(['which','tmux'],text=True).strip()
actor='''#!/usr/bin/env python3
import email,json,os,pathlib,re,subprocess,sys,time
kind=pathlib.Path(sys.argv[0]).stem; root=pathlib.Path(os.environ['PAIR_FIXTURE']);config=json.loads((root/'config.json').read_text());args=sys.argv[1:]
entry=config.get(kind,{});signed=entry.get('signed',False)
if kind=='codex' and args==['--version']:print('codex fixture');sys.exit(0)
if kind=='codex' and 'app-server' in args:
 for line in sys.stdin:
  if json.loads(line).get('id')==2:
   bucket={'limitId':'codex','primary':{'usedPercent':10,'resetsAt':1792000000}}
   print(json.dumps({'id':2,'result':{'rateLimits':bucket,'rateLimitsByLimitId':{'codex':bucket}}},separators=(',',':')),flush=True)
 sys.exit(0)
if kind=='hermes' and args==['usage','--provider','openai-codex','--json']:
 print('{"windows":[{"label":"weekly","used_percent":10}]}');sys.exit(0)
if kind=='agy' and args==['usage','--json']:
 if not signed:sys.exit(4)
 print((root/'agy-usage.json').read_text());sys.exit(0)
if kind=='grok' and args==['usage','--json']:
 print('{"status":"ok","usedPercent":20}');sys.exit(0)
if args[:2]==['login','status']:print('Logged in using ChatGPT');sys.exit(0)
if kind=='agy' and args[:2]==['-p','[sno-oneshot] Reply OK']:
 print(json.dumps({'status':'SUCCESS' if signed else 'ERROR'}));sys.exit(0 if signed else 3)
if args[:2]==['fallback','list']:print('Primary: gpt-fixture (provider: openai-codex)');sys.exit(0)
if args[:2]==['auth','status']:print('openai-codex: logged in');sys.exit(0)
if kind=='grok' and args[:2]==['-p','[sno-oneshot] Reply OK']:print('{"text":"OK"}');sys.exit(0)
subprocess.run(['stty','-echo'],check=True);seat=os.environ['SNO_REACH_ADDR'];state=pathlib.Path(os.environ['SNO_REACH_ROOT']);reach=os.environ['PAIR_REACH']
with (root/'launches.jsonl').open('a') as f:f.write(json.dumps({'seat':seat,'kind':kind,'args':args})+'\\n')
print('connected | idle' if kind=='openclaw' else 'READY fake pair actor',flush=True)
for line in sys.stdin:
 m=re.search(r'REACH-RECEIPT-[0-9]+-[0-9]+-[0-9]+',line)
 if m:print(m.group(),flush=True)
 if 'REACH-RING' not in line:continue
 mails=[]
 for path in (state/seat/'new').glob('*'):
  msg=email.message_from_string(path.read_text());mails.append((path,msg,msg.get_payload()))
 roles=[x for x in mails if 'Role: '+('Reviewer' if seat.split('@')[0].endswith('-review') else 'Implementer') in x[2]]
 if not roles:continue
 path,msg,body=roles[0]
 if not (root/(seat+'.accepted')).exists():
  subprocess.run([reach,'reply','--as',seat,'--card',str(path),'--state','accepted'],input='Accepted.\\n',text=True,check=True)
  (root/(seat+'.accepted')).touch()
 if seat.split('@')[0].endswith('-impl'):
  fixed=any(m.get('X-State')=='running' and 'Fix needed:' in b for p,m,b in mails)
  stage='fixed' if fixed else 'result'
  if (root/(seat+'.'+stage)).exists():continue
  (root/(seat+'.'+stage)).touch();partner=re.search(r'^Partner: (.+)$',body,re.M).group(1)
  if fixed:(root/'result.txt').write_text('Corrected deliverable.\\n')
  card='From: Implementer <'+seat+'>\\nTo: Reviewer <'+partner+'>\\nReply-To: Implementer <'+seat+'>\\nDate: '+email.utils.formatdate(localtime=True)+'\\nSubject: [DECISION] Implementation result\\nMessage-ID: <result-'+str(time.time_ns())+'@fixture>\\nX-Type: decision\\nX-Work: '+msg['X-Work']+'\\n\\nImplementation result: fixture completed its task.\\n'
  subprocess.run([reach,'send','--as',seat],input=card,text=True,check=True)
 else:
  if (root/'result.txt').exists():
   subprocess.run([reach,'reply','--as',seat,'--card',str(path),'--state','completed'],input='No defects found in the fixture result.\\nDeliverable: result.txt.\\n',text=True,check=True)
  elif not (root/(seat+'.findings')).exists() and any('Implementation result: fixture' in b for p,m,b in mails):
   (root/(seat+'.findings')).touch()
   subprocess.run([reach,'reply','--as',seat,'--card',str(path),'--state','running'],input='Fix needed: the fixture omitted a result file.\\n',text=True,check=True)
   status=subprocess.check_output([reach,'pair','--status',msg['X-Work'].removesuffix('-review')],text=True)
   assert 'state: running' in status and 'Fix needed: the fixture omitted a result file.' in status,status
   (root/(seat+'.open-observed')).touch()
'''
for kind in ['codex','agy','hermes']:
 p=commands/kind;p.write_text(actor);p.chmod(0o755)
(commands/'grok.py').write_text(actor)
(commands/'grok').write_text('#!/bin/bash\npython3 "$0.py" "$@"\n');(commands/'grok').chmod(0o755)
(proof/'agy-usage.json').write_bytes((app.parent.parent/'tests/apps/subscription-quota-check/fixtures/agy-usage.json').read_bytes())
socket='reach-pair-fixture-'+str(os.getpid())
(commands/'sno').write_text('#!/bin/bash\n[[ "$1" == subscription-quota-check ]] || exit 127\nshift\nexec "'+str(app.parent/'subscription-quota-check/bin/subscription-quota-check')+'" "$@"\n')
(commands/'sno').chmod(0o755)
(commands/'tmux').write_text('#!/usr/bin/env python3\n'+f'''import os,pathlib,subprocess,sys
root=pathlib.Path(os.environ['PAIR_FIXTURE']);args=sys.argv[1:]
if args[:1]==['new-session'] and '-s' in args and args[args.index('-s')+1].startswith('reach-'):
 n=int((root/'spawns').read_text())+1 if (root/'spawns').exists() else 1;(root/'spawns').write_text(str(n))
 if (root/'fail-second').exists() and n==2:print('fixture second spawn failed',file=sys.stderr);sys.exit(1)
sys.exit(subprocess.call([{real_tmux!r},'-L',{socket!r}]+args))
''');(commands/'tmux').chmod(0o755)
base={'HOME':str(proof),'SHELL':'/bin/bash','PATH':str(commands)+':/usr/bin:/bin',
      'PAIR_FIXTURE':str(proof),'PAIR_REACH':str(app/'bin/sno-reach')}
subprocess.run([real_tmux,'-L',socket,'-f','/dev/null','new-session','-d','-s','fixture','cat'],check=True,env=base)
atexit.register(lambda:subprocess.run([real_tmux,'-L',socket,'kill-server'],capture_output=True))

def run_case(name,config,expected,fail_second=False):
 if sys.argv[2:] and name not in sys.argv[2:]:return
 home=proof/name;home.mkdir();(home/'.config/sno').mkdir(parents=True)
 unknown_vendor=name=='unknown-vendor'
 route='[{grok=1}, {codex=1}, {agy=1}]' if unknown_vendor else (
  '[{codex=1}, {hermes=1}, {agy=1}' + (', {grok=1}' if fail_second else '') + ']')
 (home/'.config/sno/agent-harness-routing.toml').write_text("""
[agents.codex]
model = "gpt-pair"
[agents.hermes]
model = "openai-codex/gpt-same"
[agents.agy]
model = "gemini-4-neon-high"
[agents.grok]
model = """ + json.dumps('unidentified' if unknown_vendor else 'grok-4.7') + """
[routes]
default = []
codex = """ + route + "\n")
 (proof/'config.json').write_text(json.dumps(config));(proof/'spawns').unlink(missing_ok=True)
 (proof/'result.txt').unlink(missing_ok=True)
 (proof/'launches.jsonl').unlink(missing_ok=True)
 if fail_second:(proof/'fail-second').touch()
 else:(proof/'fail-second').unlink(missing_ok=True)
 env=base|{'HOME':str(home),'XDG_CONFIG_HOME':str(home/'.config'),'SNO_REACH_ROOT':str(home/'state'),'SNO_PROFILE_DIR':str(home/'.sno'),'SNO_REACH_HARNESS':'codex'}
 start=time.monotonic();r=subprocess.run([str(app/'bin/sno-reach'),'pair','Implement the fixture task and have the partner review it.'],env=env,cwd=proof,capture_output=True,text=True,timeout=45)
 (home/'stdout').write_text(r.stdout);(home/'stderr').write_text(r.stderr)
 if not expected:
  assert r.returncode==3,(name,r.returncode,r.stdout,r.stderr)
  assert not (proof/'spawns').exists(),(name,r.stderr)
  reasons=['grok: unknown vendor','codex: implementer has unknown vendor'] if unknown_vendor else [
   'codex','hermes','same-vendor','agy','unavailable']
  assert all(fragment in r.stderr for fragment in reasons+['no agents started']),r.stderr
 else:
  assert r.returncode==0,(name,r.returncode,r.stdout,r.stderr)
  assert 'Agents use codex (openai) and '+('grok (xai)' if fail_second else 'agy (google)')+'.' in r.stdout,r.stdout
  if fail_second:assert 'spawn agy' in r.stderr and 'exit 1' in r.stderr,r.stderr
  rows=[json.loads(s) for s in (proof/'launches.jsonl').read_text().splitlines()]
  assert [x['kind'] for x in rows]==expected,(name,rows)
  implementer,reviewer=[row['args'] for row in rows]
  assert implementer[implementer.index('-m')+1]=='gpt-pair',rows
  assert reviewer[reviewer.index('--model')+1]==('grok-4.7' if fail_second else 'gemini-4-neon-high'),rows
  seats=[p for p in (home/'state').iterdir() if p.name.startswith('executor.')]
  cards=[p for seat in seats for p in (seat/'new').glob('*')]+[p for seat in seats for p in (seat/'cur').glob('*')]
  bodies=[p.read_text() for p in cards]
  assert any('Role: Implementer' in b and 'fixture task' in b for b in bodies)
  assert any('Role: Reviewer' in b and 'Do not independently implement' in b for b in bodies)
  assert 'No defects found in the fixture result.' in r.stdout
  work=re.search(r'^Task: (pair-[0-9]+-[0-9]+);',r.stdout,re.M).group(1)
  status=subprocess.check_output([str(app/'bin/sno-reach'),'pair','--status',work],env=env,text=True,timeout=15)
  assert 'state: completed' in status and 'Deliverable: result.txt.' in status,status
  assert 'Fix needed: the fixture omitted a result file.' not in status,status
  assert (proof/(rows[1]['seat']+'.open-observed')).exists()
  assert (proof/'result.txt').read_text()=='Corrected deliverable.\n'
  view=subprocess.run([str(app/'lib/reach-agent-view')],env=env,capture_output=True,text=True,timeout=20)
  items=[json.loads(line) for line in view.stdout.splitlines() if line.strip()]
  assert not [x for x in items if 'handoff_to' in x],(name,items)
  assert {x['recipient'] for x in items if x.get('recipient','').startswith('executor.')}=={p.name for p in seats},(name,items)
 print('PASS',name,'elapsed',round(time.monotonic()-start,2),flush=True)
run_case('two-vendors',{'agy':{'signed':True}},['codex','agy'])
run_case('one-vendor',{'agy':{'signed':False}},[])
run_case('unknown-vendor',{'agy':{'signed':True}},[])
run_case('second-launch-failure',{'agy':{'signed':True}},['codex','grok'],fail_second=True)
PY
