#!/usr/bin/env bash
set -Eeuo pipefail
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROBE="${PROBE:-$HERE/../../../apps/subscription-quota-check/bin/subscription-quota-check}"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
REAL_DATE="$(command -v date)"
mkdir -p "$WORK/bin" "$WORK/home" "$WORK/config/sno"
cat >"$WORK/bin/date" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "$*" == '-u +%s' ]]; then printf '1791504000\n'; else exec "$REAL_DATE" "$@"; fi
SH
chmod +x "$WORK/bin/date"
export REAL_DATE HOME="$WORK/home" XDG_CONFIG_HOME="$WORK/config" PATH="$WORK/bin:$HERE/stubs:$PATH"
export STUB_CLAUDE_PAYLOAD="$WORK/claude.json" STUB_CODEX_PAYLOAD="$WORK/codex.json"
sed 's/RESET_LATER/1792000000/g' "$HERE/fixtures/codex-go.json" >"$STUB_CODEX_PAYLOAD"
printf '[routes]\ndefault=[{claude-code=1}]\n' >"$XDG_CONFIG_HOME/sno/agent-harness-routing.toml"
passed=0 failed=0
run() { RC=0; OUT="$("$PROBE" "$@" 2>"$WORK/error")" || RC=$?; }
check() {
  local actual
  actual="$(jq -c "$2" <<<"$OUT")"
  if [[ "$actual" == "$3" ]]; then
    passed=$((passed+1)); printf 'ok %s - %s\n' "$((passed+failed))" "$1"
  else
    failed=$((failed+1)); printf 'not ok %s - %s: expected %s, got %s\n' "$((passed+failed))" "$1" "$3" "$actual"
  fi
}
printf 'TAP version 13\n'
for limits in empty inactive; do
  for window in five_hour seven_day; do
    jq --arg window "$window" --arg limits "$limits" '
      .rate_limits.five_hour.resets_at="2026-10-09T01:00:00Z"
      | .rate_limits.seven_day.resets_at="2026-10-13T00:00:00Z"
      | .rate_limits[$window].utilization=100
      | .rate_limits.limits |= (if $limits=="empty" then [] else map(.is_active=false) end)
    ' "$HERE/fixtures/claude-go.json" >"$STUB_CLAUDE_PAYLOAD"
    run --vendor claude --json
    if [[ "$window" == five_hour ]]; then
      check "$limits limits, full five-hour report" "[$RC,.ok,.verdict,.exit_code,.vendors[0].state,.vendors[0].verdict,.vendors[0].blocking]" \
        '[1,false,"wait",1,"blocked","wait",{"limit_id":"session","used_pct":100,"resets_at":"2026-10-09T01:00:00Z","seconds_to_reset":3600}]'
    else
      check "$limits limits, full weekly report" "[$RC,.ok,.verdict,.exit_code,.vendors[0].state,.vendors[0].verdict,.vendors[0].blocking]" \
        '[1,false,"wait",1,"blocked","wait",{"limit_id":"weekly_all","used_pct":100,"resets_at":"2026-10-13T00:00:00Z","seconds_to_reset":345600}]'
    fi
    run --agent claude-code
    check "$limits limits, full $window agent read" "[$RC,.ok,.vendor.state,.vendor.verdict]" '[1,false,"blocked","wait"]'
    run --pick handoff --from codex --json
    check "$limits limits, full $window cannot receive handoff" "[$RC,.chosen,.candidates,.skipped[0].agent,.skipped[0].reason]" \
      '[0,null,[],"claude-code","no-quota"]'
  done
done
jq '.rate_limits.limits=[] | .rate_limits.five_hour.utilization=99
  | .rate_limits.five_hour.resets_at="2026-10-09T01:00:00Z"
  | .rate_limits.seven_day.resets_at="2026-10-13T00:00:00Z"' \
  "$HERE/fixtures/claude-go.json" >"$STUB_CLAUDE_PAYLOAD"
run --vendor claude --json
check 'Non-full fallback remains usable' "[$RC,.ok,.verdict,.vendors[0].state,.vendors[0].blocking]" '[0,true,"short_only","ok",null]'
run --pick handoff --from codex --json
check 'Non-full fallback remains a handoff candidate' "[$RC,.chosen.agent,.chosen.verdict,.skipped]" '[0,"claude-code","short_only",[]]'
mkdir -p "$HOME/.claude"
printf '{"claudeAiOauth":{"accessToken":"fixture-private-value"}}\n' >"$HOME/.claude/.credentials.json"
cat >"$WORK/bin/curl" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$*" != *fixture-private-value* && "${*: -1}" == https://api.anthropic.com/api/oauth/usage ]] || exit 2
output='' header='' beta=''
while (($#)); do
  case "$1" in
    -H)
      case "$2" in
        @-) header="$(cat)" ;;
        @*) header="$(cat "${2#@}")" ;;
        'anthropic-beta: oauth-2025-04-20') beta="$2" ;;
      esac
      shift ;;
    -o) output="$2"; shift ;;
  esac
  shift
done
[[ "$header" == 'Authorization: Bearer fixture-private-value' && -n "$beta" ]] || exit 2
cat "$STUB_OAUTH_PAYLOAD" >"$output"
printf '%s' "${STUB_OAUTH_STATUS:-200}"
SH
chmod +x "$WORK/bin/curl"
export STUB_OAUTH_PAYLOAD="$WORK/oauth.json"
cat >"$STUB_OAUTH_PAYLOAD" <<'JSON'
{
  "five_hour":{"utilization":10,"resets_at":null},
  "seven_day":{"utilization":55,"resets_at":"2026-10-13T00:00:00Z"},
  "seven_day_opus":null,
  "seven_day_sonnet":null,
  "extra_usage":{"is_enabled":true},
  "limits":[
    {"kind":"weekly_all","percent":55,"resets_at":"2026-10-13T00:00:00Z","is_active":false},
    {"kind":"weekly_scoped","percent":100,"resets_at":"2026-10-13T00:00:00Z","scope":{"model":{"display_name":"Fable"}},"is_active":true}
  ]
}
JSON
STUB_CLAUDE_MODE=silent run --agent claude-code
check 'OAuth blocks on an exhausted model window despite extra usage' \
  "[$RC,.vendor.verdict,.vendor.tightest_window.limit_id,.vendor.tightest_window.used_pct,.vendor.model_scoped]" \
  '[1,"wait","weekly_scoped",100,[{"model":"Fable","used_pct":100,"resets_at":"2026-10-13T00:00:00Z"}]]'
# A user who moved Claude Code's folder keeps the login there; what lies in the usual place is an older one.
mkdir -p "$WORK/moved" && mv "$HOME/.claude/.credentials.json" "$WORK/moved/"
printf '{"claudeAiOauth":{"accessToken":"older-login"}}\n' >"$HOME/.claude/.credentials.json"
STUB_CLAUDE_MODE=silent CLAUDE_CONFIG_DIR="$WORK/moved" run --agent claude-code
check 'The login is read from the folder that CLAUDE_CONFIG_DIR names' "[$RC,.vendor.verdict,.vendor.tightest_window.limit_id]" \
  '[1,"wait","weekly_scoped"]'
mv "$WORK/moved/.credentials.json" "$HOME/.claude/"
# On a Mac the login is in the keychain, one entry for each moved folder: the name ends in the start of the folder's SHA-256.
cat >"$WORK/bin/security" <<'SH'
#!/usr/bin/env bash
[[ "$*" == "find-generic-password -s Claude Code-credentials-$(printf '%s' "$CLAUDE_CONFIG_DIR" | sha256sum | cut -c1-8) -w" ]] || exit 44
printf '{"claudeAiOauth":{"accessToken":"fixture-private-value"}}\n'
SH
chmod +x "$WORK/bin/security"
OSTYPE=darwin24 STUB_CLAUDE_MODE=silent CLAUDE_CONFIG_DIR="$WORK/moved" run --agent claude-code
check 'The keychain entry of a moved folder is read' "[$RC,.vendor.verdict,.vendor.tightest_window.limit_id]" \
  '[1,"wait","weekly_scoped"]'
rm "$WORK/bin/security"
cat >"$STUB_OAUTH_PAYLOAD" <<'JSON'
{
  "five_hour":null,
  "seven_day":{"utilization":61.0,"utilization_precise":60.1,"resets_at":"2026-12-14T22:00:00.828384+00:00","limit_dollars":null,"used_dollars":null,"remaining_dollars":null,"locked_reason":null},
  "seven_day_oauth_apps":null,
  "seven_day_opus":null,
  "seven_day_sonnet":null,
  "extra_usage":{"is_enabled":true,"monthly_limit":10000,"used_credits":0.0,"utilization":null,"currency":"USD"},
  "limits":[{"kind":"weekly_all","group":"weekly","percent":61,"severity":"normal","resets_at":"2026-12-14T22:00:00.828384+00:00","scope":null,"is_active":true,"percent_precise":60.1}],
  "meter":{"show_from":70.0,"warning":75.0,"critical":90.0},
  "spend":{"percent":0,"severity":"normal","enabled":true},
  "member_dashboard_available":false,
  "seven_day_breakdown":{"as_of":"2026-12-11T03:52:13.874421+00:00","rows":[]},
  "weekly_scoped_shares":[{"limit_index":1,"used_percent_of_weekly":30,"allowance_percent_of_weekly":50}]
}
JSON
STUB_CLAUDE_MODE=silent run --agent claude-code
check 'OAuth reads the weekly window alongside response metadata' \
  "[$RC,.vendor.verdict,.vendor.tightest_window.limit_id,.vendor.tightest_window.used_pct,.vendor.tightest_window.resets_at,.vendor.reason]" \
  '[0,"go","weekly_all",61,"2026-12-14T22:00:00.828384+00:00",null]'
printf '%s\n' '{"five_hour":{"utilization":null},"seven_day":{"utilization":0},"extra_usage":{"is_enabled":true,"utilization":100}}' >"$STUB_OAUTH_PAYLOAD"
STUB_CLAUDE_MODE=silent run --agent claude-code
check 'OAuth ignores null utilization and extra usage while accepting zero utilization' \
  "[$RC,.vendor.verdict,.vendor.five_hour,.vendor.tightest_window.limit_id,.vendor.tightest_window.used_pct]" \
  '[0,"go",null,"seven_day",0]'
STUB_OAUTH_STATUS=401 run --agent claude-code
check 'Only an unauthorized response falls back to the CLI' "[$RC,.vendor.verdict,.vendor.tightest_window.used_pct]" '[0,"short_only",99]'
STUB_OAUTH_STATUS=429 run --agent claude-code
check 'Rate-limited OAuth read stays unknown' "[$RC,.vendor.verdict]" '[3,"unknown"]'
[[ "$OUT $(<"$WORK/error")" != *fixture-private-value* ]] || failed=$((failed+1))
printf '1..%s\nClaude fallback selftest: %s passed, %s failed\n' "$((passed+failed))" "$passed" "$failed"
((failed==0))
