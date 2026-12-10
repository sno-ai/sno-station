#!/usr/bin/env bash
# A heartbeat armed inside a Gemini conversation delivers each tick into that conversation, and
# the conversation id is the heartbeat's owner, ahead of an inherited Claude Code session id:
#   Antigravity CLI  the conversation is ANTIGRAVITY_CONVERSATION_ID, which agy gives the commands
#                    it runs; print route `agy --conversation <id> -p <tick>`
#   Gemini CLI       its commands get no id, so the nearest Gemini CLI process names the
#                    conversation through the pid record Sno's SessionStart hook writes;
#                    print route `gemini -r <id> --skip-trust -p <tick>`
#   pane             either runtime running interactively in the arming tmux pane gets the tick typed
# A failed print run is logged with its exit code and stderr, and the next tick tries again.
# Tick 1 fires at arm time, while the arming run is still writing its reply; a print run resuming
# the conversation then would interrupt that reply, so the print route skips tick 1.
# The runtimes are boundary fakes with the real process shapes: agy is a program named agy, the
# Gemini CLI runs as node with `.../bin/gemini` in argv. Both record what they were given.
set -Eeuo pipefail
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${HEARTBEAT:-$HERE/../../../apps/heartbeat/bin/heartbeat}"
[[ -x "$SCRIPT" ]] || { printf 'gemini.t: heartbeat not executable: %s\n' "$SCRIPT" >&2; exit 2; }

work="$(mktemp -d "${TMPDIR:-/tmp}/heartbeat-gemini.XXXXXX")"
socket="heartbeat-gemini-$$"
trap 'tmux -L "$socket" kill-server 2>/dev/null || true; rm -rf -- "$work"' EXIT
export HEARTBEAT_STATE="$work/state" SNO_PROFILE_DIR="$work/profile" SCRIPT work
# tmux runs pane commands through the login shell, whose startup files can put the real agy and
# gemini ahead of the fakes: panes use bash, an empty home, and the fakes by absolute path.
export HOME="$work/home" SHELL=/bin/bash
export GROK_HOME="$work/grok"
mkdir -p "$HOME"
unset HEARTBEAT_OWNER CLAUDECODE CURSOR_AGENT CURSOR_CONVERSATION_ID ANTIGRAVITY_CONVERSATION_ID GEMINI_CLI \
  GROK_SESSION_ID OPENCODE_SESSION_ID SNO_REACH_ADDR TMUX TMUX_PANE
# Started from a Claude Code shell, a Gemini conversation inherits its session id.
export CLAUDE_CODE_SESSION_ID=claude-session-outside
conversation=9408b825-65ba-48fc-831c-8ca61fb6dbb0 cli_conversation=56119ee2-2770-4b7a-8916-c9c02f3291f1
failures=0
ok() { printf 'ok    %s\n' "$1"; }
fail() { printf 'FAIL  %s\n      %s\n' "$1" "${2:-}"; failures=$((failures + 1)); }
expect() { if grep -qF -- "$3" "$2" 2>/dev/null; then ok "$1"; else fail "$1" "missing [$3] in $2: $(head -c 600 "$2" 2>/dev/null)"; fi; }
wait_for() { local i; for ((i = 0; i < 100; i++)); do grep -qF -- "$2" "$1" 2>/dev/null && return 0; sleep 0.1; done; }

mkdir -p "$work/bin" "$work/profile/gemini/pids"
# agy: with -p a print run, failing once the way a refused run does; without it an interactive
# window that reads what is typed into its pane.
cat >"$work/bin/agy" <<EOF
#!/bin/bash
if [[ " \$* " == *" -p "* ]]; then
  printf '%s\n' "\$*" >>"$work/agy-calls"
  if [[ ! -e "$work/agy-failed-once" ]]; then : >"$work/agy-failed-once"; printf 'PERMISSION_DENIED (403): refused once\n' >&2; exit 3; fi
  exit 0
fi
cat >"\$1"
EOF
# gemini: `-r` is a print run; otherwise the CLI process (node, `.../bin/gemini` in argv) runs the
# session in gemini-session.sh: its SessionStart hook writes the pid record, then the model runs
# the heartbeat as a shell command.
cat >"$work/bin/gemini" <<EOF
#!/bin/bash
if [[ "\${1-}" == -r ]]; then printf '%s\n' "\$*" >>"$work/gemini-calls"; exit 0; fi
exec -a node "$work/bin/MainThread" -c 'source "\$1"; exit \$?' "\$0" "$work/gemini-session.sh" "\$@"
EOF
# Arguments: <mode pane|print> <output file> <heartbeat arguments...>
cat >"$work/gemini-session.sh" <<EOF
mode="\$2" out="\$3"; shift 3
printf '{"conversation_id":"$cli_conversation","runtime":"gemini","transcript_path":"/t.jsonl","at":"2026-12-01T00:00:00.000Z"}\n' \
  >"$work/profile/gemini/pids/\$\$.json"
if [[ "\$mode" == print ]]; then "$SCRIPT" "\$@" >"\$out" 2>&1; exit; fi
"$SCRIPT" "\$@" >"\$out.arm" 2>&1 &
cat >"\$out"
EOF
chmod +x "$work/bin/agy" "$work/bin/gemini"
cp "$(command -v bash)" "$work/bin/MainThread"
export PATH="$work/bin:$PATH"
tmux -L "$socket" -f /dev/null new-session -d -s shell "cat >'$work/shell.txt'"
tmux -L "$socket" new-session -d -s agy "'$work/bin/agy' '$work/agy-pane.txt'"
tmux_env="$(tmux -L "$socket" display-message -p '#{socket_path},#{pid},0')"
pane_of() { tmux -L "$socket" display-message -p -t "$1" '#{pane_id}'; }

# ---- agy print mode, armed from a tmux pane that runs no agy ----
TMUX="$tmux_env" TMUX_PANE="$(pane_of shell)" ANTIGRAVITY_CONVERSATION_ID="$conversation" ANTIGRAVITY_AGENT=1 \
  "$SCRIPT" --interval 1s --label print --log "$work/print.log" --max-ticks 3 -- echo build-at-42 >"$work/print.out" 2>&1
expect 'agy print: arming names the Gemini route, not a Monitor reader' "$work/print.out" \
  "armed from Gemini conversation $conversation. Each tick arrives in this conversation as a message (print route)"
if grep -q 'Monitor(' "$work/print.out"; then fail 'agy print: no Monitor line' "$(cat "$work/print.out")"; else ok 'agy print: no Monitor line'; fi
expect 'agy print: the conversation owns the heartbeat, ahead of the inherited Claude id' "$work/print.log" "owner=$conversation"
expect 'agy print: a refused run is logged with exit code and stderr' "$work/print.log" \
  'tick=2 gemini print delivery FAILED exit=3 stderr=PERMISSION_DENIED (403): refused once'
runs="$(grep -oE "^--conversation $conversation -p .*tick=[0-9]+ (ok|STOPPED)" "$work/agy-calls" | grep -oE 'tick=[0-9]+ (ok|STOPPED)' | tr '\n' ',')"
if [[ "$runs" == 'tick=2 ok,tick=3 ok,tick=3 STOPPED,' ]]; then ok 'agy print: no run at tick 1, then one per tick and one for the ending, no retry'
else fail 'agy print: no run at tick 1, then one per tick and one for the ending, no retry' "$runs"; fi
expect 'agy print: tick 1 still reaches the log' "$work/print.log" '[print] tick=1 ok build-at-42'
expect 'agy print: the tick line is the prompt' "$work/agy-calls" '[print] tick=3 ok build-at-42'
if [[ -s "$work/shell.txt" ]]; then fail 'agy print: nothing is typed into the pane without agy' "$(cat "$work/shell.txt")"
else ok 'agy print: nothing is typed into the pane without agy'; fi

# ---- agy interactive in tmux ----
TMUX="$tmux_env" TMUX_PANE="$(pane_of agy)" ANTIGRAVITY_CONVERSATION_ID="$conversation" ANTIGRAVITY_AGENT=1 \
  "$SCRIPT" --interval 1s --label agy-pane --log "$work/agy-pane.log" --max-ticks 1 -- echo pane-tick >"$work/agy-pane.out"
wait_for "$work/agy-pane.txt" 'pane-tick'
expect 'agy pane: arming names the pane route' "$work/agy-pane.out" '(pane route)'
expect 'agy pane: the tick is typed into the agy pane and submitted' "$work/agy-pane.txt" '[agy-pane] tick=1 ok pane-tick'

# ---- Gemini CLI interactive in tmux: the pid record names the conversation ----
tmux -L "$socket" new-session -d -s cli -e TMUX="$tmux_env" \
  "'$work/bin/gemini' pane '$work/cli-pane.txt' --interval 1s --label cli-pane --log '$work/cli-pane.log' --max-ticks 1 -- echo cli-tick"
wait_for "$work/cli-pane.txt" 'cli-tick'
expect 'gemini pane: arming names the conversation from the pid record' "$work/cli-pane.txt.arm" \
  "armed from Gemini conversation $cli_conversation. Each tick arrives in this conversation as a message (pane route)"
expect 'gemini pane: the conversation owns the heartbeat' "$work/cli-pane.log" "owner=$cli_conversation"
expect 'gemini pane: the tick is typed into the Gemini CLI pane and submitted' "$work/cli-pane.txt" '[cli-pane] tick=1 ok cli-tick'

# ---- Gemini CLI print mode: not in a pane ----
gemini print "$work/cli-print.out" --interval 1s --label cli-print --log "$work/cli-print.log" --max-ticks 2 -- echo cli-print-tick
expect 'gemini print: arming names the print route' "$work/cli-print.out" '(print route)'
expect 'gemini print: arming says the first tick goes only to the log' "$work/cli-print.out" \
  "the first tick, at arm time, goes only to the log $work/cli-print.log"
expect 'gemini print: the tick resumes the conversation in print mode with --skip-trust' "$work/gemini-calls" \
  "-r $cli_conversation --skip-trust -p "
expect 'gemini print: the tick line is the prompt' "$work/gemini-calls" '[cli-print] tick=2 ok cli-print-tick'
if grep -q 'tick=1 ' "$work/gemini-calls"; then fail 'gemini print: no run at tick 1, while the arming run still answers' "$(cat "$work/gemini-calls")"
else ok 'gemini print: no run at tick 1, while the arming run still answers'; fi
gemini print "$work/cli-end.out" --interval 1s --label cli-end --log "$work/cli-end.log" --max-ticks 1 -- echo cli-end-tick
expect 'gemini print: an ending inside the first interval still reaches the conversation' "$work/gemini-calls" '[cli-end] tick=1 STOPPED'
if grep -q '\[cli-end\] tick=1 ok' "$work/gemini-calls"; then fail 'gemini print: the tick-1 line itself stays out' "$(cat "$work/gemini-calls")"
else ok 'gemini print: the tick-1 line itself stays out'; fi

cat >"$work/bin/grok" <<'EOF'
#!/bin/bash
[[ $1 == --tool ]] || exit 2
shift
"$@"
exit $?
EOF
chmod +x "$work/bin/grok"
: >"$work/gemini-calls"
GROK_SESSION_ID=grok-parent grok --tool gemini print "$work/cli-nested.out" --interval 1s --label cli-nested \
  --log "$work/cli-nested.log" --max-ticks 2 -- echo nested-gemini-tick
expect 'Gemini under Grok owns the heartbeat' "$work/cli-nested.log" 'owner=56119ee2-2770-4b7a-8916-c9c02f3291f1'
expect 'Gemini under Grok receives the second tick in its own session' "$work/gemini-calls" \
  '-r 56119ee2-2770-4b7a-8916-c9c02f3291f1 --skip-trust -p '
expect 'Gemini under Grok receives the nested tick' "$work/gemini-calls" '[cli-nested] tick=2 ok nested-gemini-tick'

((failures == 0)) || { printf 'heartbeat gemini: %d FAILED\n' "$failures"; exit 1; }
printf 'heartbeat gemini: ALL PASS\n'
