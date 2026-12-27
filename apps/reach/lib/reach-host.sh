# shellcheck shell=bash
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

readonly ADDRESS_RE='^[a-z][a-z0-9-]{0,31}\.[a-z0-9][a-z0-9-]{0,63}@[a-z0-9][a-z0-9.-]{0,252}$'

# Only command inputs may repair the host. Mail headers stay strict.
reach_normalize_address() {
    local -n input_address="$1"
    local normalized="$input_address"
    [[ "$normalized" =~ $ADDRESS_RE ]] && return 0
    if [[ "$normalized" == *@?* ]]; then
        normalized="${input_address%@*}@$(reach_normalize_host "${input_address##*@}")" || {
            printf 'reach: could not normalize the host in %s\n' "$input_address" >&2
            return 74
        }
    fi
    if [[ ! "$normalized" =~ $ADDRESS_RE ]]; then
        printf 'reach: invalid address: %s; rule=%s\n' "$input_address" "$ADDRESS_RE" >&2
        return 64
    fi
    input_address="$normalized"
}

reach_input_address() {
    reach_normalize_address "$1" || exit $?
}
