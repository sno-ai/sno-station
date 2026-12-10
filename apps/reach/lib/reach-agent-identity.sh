# shellcheck shell=bash
# Who is asking is the nearest agent above this process. CLAUDECODE and CLAUDE_PID are inherited by
# everything a Claude Code conversation starts, so an agent such as Codex started from Claude is
# its own agent, and a Claude Code background session (a fork, --bg or a reused spare) is not the
# conversation it came from.

# One ps call lists every process and costs as much as asking for one, so a busy machine pays for the
# whole table once instead of twice per ancestor. Call read_processes before the first $(...) that
# uses the functions below, or each command substitution reads the table again.
declare -A PROCESS_PARENT=() PROCESS_NAME=()
read_processes() {
    ((${#PROCESS_PARENT[@]})) && return
    local pid ppid comm
    while read -r pid ppid comm; do
        PROCESS_PARENT[$pid]="$ppid" PROCESS_NAME[$pid]="${comm##*/}"
    done < <(ps -A -o pid= -o ppid= -o comm= 2>/dev/null)
}

# Prints the harness of the nearest agent, or nothing.
nearest_agent() {
    local pid=$$
    read_processes
    while [[ "$pid" =~ ^[0-9]+$ ]] && ((pid > 1)); do
        if [[ -n "${CLAUDE_PID:-}" && "$pid" == "$CLAUDE_PID" ]]; then
            printf 'claude-code\n'
            return
        fi
        case "${PROCESS_NAME[$pid]-}" in
            codex | codex-*) printf 'codex\n'; return ;;
            cursor-agent) printf 'cursor\n'; return ;;
            grok) printf 'grok\n'; return ;;
            opencode | opencode-pty) printf 'opencode\n'; return ;;
            hermes) printf 'hermes\n'; return ;;
            openclaw) printf 'openclaw\n'; return ;;
            agy) printf 'gemini\n'; return ;;
        esac
        case "${PROCESS_NAME[$pid]-}" in
            gemini | node | MainThread) ! gemini_cli_process "$pid" || { printf 'gemini\n'; return; } ;;
        esac
        pid="${PROCESS_PARENT[$pid]-}"
    done
}

# True when the process is the Gemini CLI. It runs as node and is named MainThread, so only its
# command line shows it.
gemini_cli_process() {
    case " $(ps -o args= -p "$1" 2>/dev/null)" in
        */bin/gemini\ * | */bin/gemini | *@google/gemini-cli*) return 0 ;;
    esac
    return 1
}

# True when the nearest agent is a Claude Code background session.
claude_background_session() {
    [[ "$(nearest_agent)" == claude-code ]] &&
        [[ "$(jq -r '.kind // empty' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$CLAUDE_PID.json" 2>/dev/null)" == bg ]]
}

# True when a Codex app-server is above this process. One app-server runs the tools and hooks of every
# Codex window of a user, and its terminal variables are those of the window that started it.
codex_app_server() {
    local pid=$$
    read_processes
    while [[ "$pid" =~ ^[0-9]+$ ]] && ((pid > 1)); do
        case "${PROCESS_NAME[$pid]-}" in
            codex | codex-*) [[ " $(ps -o args= -p "$pid" 2>/dev/null) " != *" app-server "* ]] || return 0 ;;
        esac
        pid="${PROCESS_PARENT[$pid]-}"
    done
    return 1
}
