#!/usr/bin/env bash
# gemini.t — `--vendor google [--seat]` and `--agent gemini` for Gemini's two runtimes.
#
# Antigravity CLI (agy): the quota its status line last showed, as the Sno status line records it
# in <profile>/gemini/quota.json (stdin `quota` object keyed by bucket id, per the agy status-line
# docs). Gemini CLI: the login type in its settings. Only the agent CLIs are fakes (an `agy` that
# exists, the Codex stub for a sender); seat lookup, runtime choice, freshness, bucket choice,
# verdict and exit code run for real.
#
# Usage: bash gemini.t     Exit: 0 all passed · 1 an assertion failed · 2 the suite could not run.
set -Eeuo pipefail
export LC_ALL=C

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROBE="${PROBE:-$HERE/../../../apps/subscription-quota-check/bin/subscription-quota-check}"
[[ -x "$PROBE" ]] || { printf 'gemini.t: cannot execute %s\n' "$PROBE" >&2; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sqc-gemini.XXXXXX")"
trap 'rm -rf -- "$WORK" 2>/dev/null || true' EXIT
NOW="$(date -u +%s)"
RESET="$(date -u -d "@$((NOW + 7200))" +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$WORK/bin"
cat >"$WORK/bin/date" <<'SH'
#!/usr/bin/env bash
if [[ "$*" == '-u +%s' ]]; then printf '%s\n' "$FIXTURE_NOW"; else exec /usr/bin/date "$@"; fi
SH
chmod +x "$WORK/bin/date"
passed=0 failed=0

ok() { passed=$((passed + 1)); printf 'ok %d - %s\n' "$((passed + failed))" "$1"; }
bad() { failed=$((failed + 1)); printf 'not ok %d - %s\n    %s\n' "$((passed + failed))" "$1" "${2:-}"; }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1" "want [$3] got [$2]"; fi; }
jqv() { jq -r "$1" <<<"$OUT"; }

# sandbox <name> [agy]: own HOME, Reach root, profile and PATH; `agy` puts a fake agy on PATH.
sandbox() {
	H="$WORK/$1"
	mkdir -p "$H/home/.gemini" "$H/reach" "$H/profile/gemini/conversations" "$H/bin" "$H/config/sno"
	[[ "${2-}" != agy ]] || { printf '#!/bin/bash\nexit 0\n' >"$H/bin/agy"; chmod +x "$H/bin/agy"; }
}
# quota <age seconds> <bucket json ...>: the file the status line writes, `at` that many seconds ago.
quota() {
	local age="$1"; shift
	jq -n --arg at "$(date -u -d "@$((NOW - age))" +%Y-%m-%dT%H:%M:%S.000Z)" '{at:$at, conversation_id:"c-agy",
		quota:(reduce ($ARGS.positional[] | fromjson) as $b ({}; . + $b))}' --args "$@" >"$H/profile/gemini/quota.json"
}
bucket() { jq -nc --arg id "$1" --argjson f "$2" --arg r "$RESET" '{($id): {remaining_fraction:$f, reset_time:$r, reset_in_seconds:7200}}'; }
seat() { # <address>
	mkdir -p "$H/reach/$1"
	jq -n --arg a "$1" '{address:$a,channel:"tmux",handle:"h:%1",identity:{kind:"tmux-pane",value:"%1"},claimed_at:1,refreshed_at:1,by:{pid:1,host:"h"},harness:"gemini"}' \
		>"$H/reach/$1/reachable.json"
}
record() { # <conversation id> <runtime> <model or null> <reach_addr> <last_event>
	jq -n --arg id "$1" --arg rt "$2" --argjson m "$3" --arg r "$4" --arg last "$5" \
		'{conversation_id:$id,runtime:$rt,project:"/p",cwd:"/p",model:$m,transcript_path:"/t.jsonl",agent_pid:1,
		  reach_addr:$r,first_seen:"2026-12-01T03:20:00.000Z",last_event:$last,ended_at:null}' \
		>"$H/profile/gemini/conversations/$1.json"
}
# run [probe args]: PATH has the sandbox bin, the Codex stub, and the system tools only.
run() {
	RC=0
	OUT="$(env -u GEMINI_API_KEY PATH="$H/bin:$WORK/bin:$HERE/stubs:/usr/bin:/bin" FIXTURE_NOW="$NOW" \
		HOME="$H/home" TMPDIR="$H" XDG_CONFIG_HOME="$H/config" \
		SNO_REACH_ROOT="$H/reach" SNO_PROFILE_DIR="$H/profile" STUB_CODEX_PAYLOAD="$WORK/codex.json" AGY_USAGE="${AGY_USAGE:-}" \
		"$PROBE" "$@" 2>"$H/err")" || RC=$?
}

printf 'TAP version 13\n'

# agy, no seat: the bucket with the least left decides.
sandbox fresh agy
quota 60 "$(bucket gemini-weekly 0.9378)" "$(bucket gemini-5h 0.5)"
run --vendor google --json
check 'agy: exit 0' "$RC" 0
check 'agy: no seat reads agy, its status-line login and Google as vendor' \
	"$(jqv '.vendors[0] | [.vendor,.agent,.runtime,.login,.model_vendor] | join(" ")')" 'google gemini agy agy-statusline google'
check 'agy: the bucket with the least left is the tightest window' \
	"$(jqv '.vendors[0] | [.tightest_window.limit_id,.tightest_window.used_pct,.verdict,.state] | join(" ")')" 'gemini-5h 50 go ok'
check 'agy: every bucket is reported' "$(jqv '[.vendors[0].buckets[] | "\(.limit_id):\(.used_pct)"] | join(" ")')" 'gemini-weekly:6.2 gemini-5h:50'
check 'agy: reset comes from the bucket reset time' "$(jqv '.vendors[0].tightest_window.seconds_to_reset')" 7200
run --vendor google --human
check 'agy: one human line' "$OUT" 'google   GO         bucket gemini-5h 50% used runtime:agy login:agy-statusline'

quota 60 "$(bucket gemini-weekly 0.9378)" "$(bucket gemini-5h 0.12)"
run --vendor google --json
check 'agy: 12% left is short_only and exits 0' "$RC $(jqv '.vendors[0].verdict')" '0 short_only'

quota 60 "$(bucket gemini-weekly 0.9378)" "$(bucket gemini-5h 0)"
run --vendor google --json
check 'agy: an empty bucket blocks: wait, exit 1' "$RC $(jqv '.vendors[0] | [.state,.verdict,.blocking.limit_id] | join(" ")')" '1 blocked wait gemini-5h'
check 'agy: overall verdict wait' "$(jqv '.verdict')" wait

quota 1200 "$(bucket gemini-weekly 0.9)"
run --vendor google --json
check 'agy: a reading 20 minutes old is unknown, exit 3, with its age' \
	"$RC $(jqv '.vendors[0] | [.state,.verdict,(.reason | test("is 1200s old, past the 900s limit"))] | join(" ")')" '3 unreadable unknown true'

rm -- "$H/profile/gemini/quota.json"
run --vendor google --json
check 'agy: no reading at all is unknown, exit 3' "$RC $(jqv '.vendors[0] | [.state,(.reason | test("quota.json is missing"))] | join(" ")')" '3 unreadable true'

# A seat: its newest conversation record names the runtime and the model.
sandbox seat-agy
quota 30 "$(bucket gemini-weekly 0.7)"
seat executor.agy@h
record older gemini null executor.agy@h 2026-12-01T03:00:00.000Z
record newer agy '"gemini-4-hydrogen-high"' executor.agy@h 2026-12-01T04:00:00.000Z
record other gemini null executor.other@h 2026-12-01T05:00:00.000Z
run --vendor google --seat executor.agy@h --json
check 'seat: the newest record of the seat decides runtime and model, even without agy on PATH' \
	"$RC $(jqv '.vendors[0] | [.runtime,.model,.seat,.tightest_window.used_pct] | join(" ")')" '0 agy gemini-4-hydrogen-high executor.agy@h 30'

run --vendor google --seat executor.none@h --json
check 'seat: an unregistered seat is unknown, exit 3' "$RC $(jqv '.vendors[0].reason')" '3 seat unknown: executor.none@h is not a registered Reach seat'

# Gemini CLI: the login type decides.
sandbox cli-key
seat executor.cli@h
record cli1 gemini null executor.cli@h 2026-12-01T04:00:00.000Z
printf '{"security":{"auth":{"selectedType":"gemini-api-key"}}}\n' >"$H/home/.gemini/settings.json"
run --vendor google --seat executor.cli@h --json
check 'Gemini CLI with an API key: n/a, pay-as-you-go, exit 0' \
	"$RC $(jqv '.vendors[0] | [.runtime,.login,.state,.verdict,(.reason | startswith("pay-as-you-go"))] | join(" ")')" \
	'0 gemini gemini-api-key not_applicable n/a true'

printf '{"security":{"auth":{"selectedType":"oauth-personal"}}}\n' >"$H/home/.gemini/settings.json"
run --vendor google --json
check 'Gemini CLI with a Google login (no agy on PATH): unknown until its quota is read, exit 3' \
	"$RC $(jqv '.vendors[0] | [.runtime,.login,.state,.verdict] | join(" ")')" '3 gemini gemini-oauth unreadable unknown'

printf '{}\n' >"$H/home/.gemini/settings.json"
run --vendor google --json
check 'Gemini CLI never logged in: needs_auth, exit 4' "$RC $(jqv '.vendors[0].state')" '4 needs_auth'

# Direct Gemini reads continue to use the status line.
sandbox agent agy
quota 30 "$(bucket gemini-weekly 0.8)"
run --agent gemini --model gemini-3-pro
check 'agent: Gemini reports Google as provider and vendor with the agy reading' \
	"$RC $(jqv '[.agent,.model,.provider,.model_vendor,.vendor.runtime,.vendor.verdict] | join(" ")')" '0 gemini gemini-3-pro google google agy go'
printf '{"at":"%s","conversation_id":"c-agy","quota":{"gemini-weekly":{"left":"most"}}}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$H/profile/gemini/quota.json"
run --agent gemini
check 'agent: a quota object of unknown shape is unknown, not a guess' "$RC $(jqv '.vendor | [.state,.verdict] | join(" ")')" '3 unreadable unknown'
sandbox live agy
cat >"$H/bin/agy" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$*" == 'usage --json' ]] || exit 2
cat "$AGY_USAGE"
SH
export AGY_USAGE="$WORK/agy.json"
cp "$HERE/fixtures/agy-usage.json" "$AGY_USAGE"
printf '[agents.agy]\nmodel="gemini-4-neon-high"\n[routes]\ndefault=[{agy=1}]\n' >"$H/config/sno/agent-harness-routing.toml"
run --agent agy
check 'Antigravity reads both windows without a status-line file' \
  "$RC $(jqv '[.agent,.model,.model_vendor,.vendor.verdict,[.vendor.buckets[].limit_id]] | @json')" \
  '0 ["agy","gemini-4-neon-high","google","go",["weekly","5h"]]'
jq '.command.data.groups[0].description="Models within this group: Gemini Neon, Gemini Carbon"' "$HERE/fixtures/agy-usage.json" >"$AGY_USAGE"
run --agent agy --model gemini-4-neon-xhigh
check 'Antigravity reads a group whose description leaves out the model version' \
  "$RC $(jqv '[.vendor.verdict,[.vendor.buckets[].limit_id]] | @json')" '0 ["go",["weekly","5h"]]'
cp "$HERE/fixtures/agy-usage.json" "$AGY_USAGE"
run --agent agy --model claude-sonnet-5-5-high
check 'Claude on Antigravity reads its own group and omits the epoch reset' \
  "$RC $(jqv '[.model_vendor,.vendor.verdict,.vendor.tightest_window.resets_at] | @json')" '0 ["anthropic","go",null]'
record live-author agy '"claude-sonnet-5-5-high"' executor.author@h '2026-12-01T04:20:00.000Z'
run --pick review --from agy --seat executor.author@h
check 'Review uses the live Antigravity author model over its tied routing model' \
	"$RC $(jqv '[.from.model,.from.vendor,.chosen.model] | @json')" '0 ["claude-sonnet-5-5-high","anthropic","gemini-4-neon-high"]'
jq '.command.data.groups[0].buckets[1].remaining_fraction=0' "$HERE/fixtures/agy-usage.json" >"$AGY_USAGE"
run --pick pair
check 'The tied group is unusable when any bucket is empty' \
  "$RC $(jqv '[.chosen,.skipped[0].agent,.skipped[0].reason] | @json')" '0 [null,"agy","no-quota"]'
run --agent agy --model gemini-4-other-high
check 'An unlisted model cannot borrow usage from a different group' \
  "$RC $(jqv '.vendor.verdict')" '3 unknown'

RC=0; "$PROBE" --vendor codex --seat executor.x@h >/dev/null 2>"$WORK/seat.err" || RC=$?
check '--seat belongs to --vendor cursor or google' "$RC $(<"$WORK/seat.err")" \
	'2 subscription-quota-check: --seat applies only to --vendor cursor or google'

printf '1..%d\n' "$((passed + failed))"
((failed == 0)) || exit 1
