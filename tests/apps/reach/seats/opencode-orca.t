#!/usr/bin/env bash
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/../test-lib.sh"

export FIXTURE="$WORK" ORCA_CLI_COMMAND="$WORK/test-bin/orca-ide"
export ORCA_TAB_ID=tab_open ORCA_TERMINAL_HANDLE=term_open
unset SNO_REACH_HARNESS CODEX_THREAD_ID
cat >"$ORCA_CLI_COMMAND" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
case "$2" in
    list)
        if [[ -f "$FIXTURE/closed" ]]; then
            printf '%s\n' '{"ok":true,"result":{"terminals":[{"connected":true,"handle":"term_other","tabId":"tab_open"}]}}'
        else
            printf '%s\n' '{"ok":true,"result":{"terminals":[{"connected":true,"handle":"term_open","tabId":"tab_open"},{"connected":true,"handle":"term_other","tabId":"tab_open"}]}}'
        fi ;;
    wait) printf '%s\n' '{"ok":true,"result":{"wait":{"satisfied":true}}}' ;;
    read) printf '%s\n' '{"ok":true,"result":{"terminal":{"tail":[]}}}' ;;
    send)
        [[ "$4" == term_open && "$5" == --text ]]
        if [[ -n "$6" ]]; then printf '%s\n' "$6" >"$FIXTURE/composer"; fi
        if [[ " $* " == *' --enter '* ]]; then cat "$FIXTURE/composer" >>"$FIXTURE/submitted"; fi
        printf '%s\n' '{"ok":true,"result":{"accepted":true}}' ;;
    *) exit 1 ;;
esac
SH
cat >"$WORK/test-bin/opencode" <<'SH'
#!/usr/bin/env bash
set -Eeuo pipefail
case "$*" in
    'api GET /api/session/ses_new/message')
        cue="$(jq -er .text "$FIXTURE/call.json")"
        receipt="$(grep -oE 'REACH-RECEIPT-[0-9]+-[0-9]+-[0-9]+' <<<"$cue")"
        jq -n --arg cue "$cue" --arg answer "$receipt"$'\nORCA-API-ANSWER' \
            '{data:[{type:"idle",outcome:"succeeded"},{type:"assistant",content:[{type:"text",text:$answer}]},{type:"user",text:$cue}]}' ;;
    'api POST /api/session/ses_new/prompt -d '*)
        if [[ "$5" == *REACH-RECEIPT-* ]]; then
            printf '%s\n' "$5" >"$FIXTURE/call.json"
        else
            printf '%s\n' "$5" >"$FIXTURE/wake.json"
        fi ;;
    *) exit 1 ;;
esac
SH
printf '#!/bin/bash\n"$@"\n' >"$WORK/test-bin/opencode-pty"
chmod +x "$ORCA_CLI_COMMAND" "$WORK/test-bin/"{opencode,opencode-pty}

tool() {
    OPENCODE_SESSION_ID="$1" HOME="$TEST_HOME" SNO_REACH_ROOT="$STATE" \
        env -u TMUX -u TMUX_PANE opencode-pty "$REACH" "${@:2}"
}

initialize "$RECEIVER" OpenCode
initialize "$OTHER" Other
initialize "$SENDER" Sender
tool ses_old register --as "$RECEIVER" --channel orca --handle term_open
tool ses_other register --as "$OTHER" --channel orca --handle term_other
jq -e '.channel == "orca" and .handle == "term_open" and .opencode_session == "ses_old"' \
    "$STATE/$RECEIVER/reachable.json" >/dev/null

reach register --opencode-session ses_new
[[ "$(ORCA_TERMINAL_HANDLE=term_other tool ses_new whoami)" == "$RECEIVER" ]]
[[ "$(tool ses_other whoami)" == "$OTHER" ]]
if tool ses_old whoami; then fail 'the old session kept the seat'; fi
pass 'Orca rebind uses the terminal handle and tools resolve by session'

invoke ring "$RECEIVER"
expect_rc 0
has "$WORK/submitted" 'REACH-RING'
[[ "$(tool ses_new whoami)" == "$RECEIVER" ]]
pass 'Orca ring submits in the right terminal and preserves its session'

invoke call "$RECEIVER" 'Say ORCA-API-ANSWER' --expect ORCA-API-ANSWER --timeout 8 --every 1
expect_rc 0
has "$WORK/out" ORCA-API-ANSWER
pass 'Orca call reads the OpenCode answer from the session API'

reach rewake
id="orca-rewake@$HOST"
card "$id" "$SENDER" "$RECEIVER" decision orca-rewake | reach send --as "$SENDER" --no-ring
invoke rewake
expect_rc 0
has "$WORK/submitted" "Message-ID <$id>"
[[ ! -e "$WORK/wake.json" ]]

touch "$WORK/closed"
id="orca-detached@$HOST"
card "$id" "$SENDER" "$RECEIVER" decision orca-detached | reach send --as "$SENDER" --no-ring
invoke rewake
expect_rc 0
has "$WORK/wake.json" "Message-ID <$id>"
pass 'rewake rings a live Orca window and uses the API after it closes'
