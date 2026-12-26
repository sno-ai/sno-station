# shellcheck shell=sh
# reach-main also embeds these functions in the POSIX sh receiver.
reach_normalize_host() (
    export LC_ALL=C
    name=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9.-' '-' |
        sed 's/^[^a-z0-9]*//' | cut -b 1-253) || return 74
    printf '%s\n' "${name:-localhost}"
)

reach_host() (
    name=$(hostname 2>/dev/null) || name=$(uname -n 2>/dev/null) || name=''
    reach_normalize_host "$name"
)
