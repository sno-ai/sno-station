#!/usr/bin/env bash
# A fresh Windows (WSL) machine is named like DESKTOP-80GVCVB, while Reach
# addresses are lowercase. The machine's own lowercase address must count as
# local: init and send deliver here without ssh, and the addresses Reach builds
# for itself (developer and notice seats) are the valid lowercase ones.
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
export SNO_PROFILE_DIR="$WORK/profile"
cat >"$WORK/test-bin/hostname" <<'SH'
#!/bin/sh
printf 'DESKTOP-80GVCVB\n'
SH
cat >"$WORK/test-bin/ssh" <<SH
#!/bin/sh
printf 'ssh %s\n' "\$*" >>"$WORK/ssh-calls"
exit 255
SH
chmod +x "$WORK/test-bin/hostname" "$WORK/test-bin/ssh"
host=desktop-80gvcvb
john="john.agent@$host"
mary="mary.agent@$host"

invoke init --as "$john" --name John
expect_rc 0
invoke init --as "$mary" --name Mary
expect_rc 0
register "$mary" >/dev/null
card "case-1@$host" "$john" "$mary" status uppercase-host >"$WORK/card"
reach send --as "$john" --no-ring <"$WORK/card" >/dev/null
message_path "$mary" "case-1@$host" >/dev/null
[[ ! -e "$WORK/ssh-calls" ]] || { cat "$WORK/ssh-calls" >&2; fail 'a local address went to ssh'; }
pass 'a lowercase address on an uppercase-named machine is local'

reach notify --type routine --subject 'uppercase host notice' >/dev/null
[[ -d "$STATE/developer.human@$host" && -d "$STATE/station.notices@$host" ]] ||
    fail "notify did not use the lowercase host: $(ls "$STATE")"
[[ -z "$(find "$STATE" -maxdepth 1 -name '*@DESKTOP-80GVCVB')" ]] || fail 'an uppercase seat was created'
pass 'notify builds lowercase developer and notice addresses'

# The installer asks Reach for this computer's name, and older public installers hand the raw one to init.
# Every name a computer can have must give a mailbox that receives mail here.
while IFS='|' read -r raw name; do
    printf '#!/bin/sh\nprintf "%%s\\n" "%s"\n' "$raw" >"$WORK/test-bin/hostname"
    actual="$(reach host)"
    [[ "$actual" == "$name" ]] || fail "host of $raw: expected $name, got $actual"
    invoke init --as "claude.onboarding@$raw" --name claude
    expect_rc 0
    invoke init --as "codex.onboarding@$name" --name codex
    expect_rc 0
    [[ "$(reach init --as "claude.onboarding@$raw" --name claude)" == INIT-UNCHANGED ]] || fail "init of $raw is not repeatable"
    [[ -d "$STATE/claude.onboarding@$name" ]] || fail "no mailbox claude.onboarding@$name: $(ls "$STATE")"
    register "codex.onboarding@$name" >/dev/null
    card "case-$name@h" "claude.onboarding@$name" "codex.onboarding@$name" status computer-names >"$WORK/card"
    reach send --as "claude.onboarding@$name" --no-ring <"$WORK/card" >/dev/null
    message_path "codex.onboarding@$name" "case-$name@h" >/dev/null
    [[ ! -e "$WORK/ssh-calls" ]] || fail "mail to $name went to ssh"
    pass "a computer named $raw is $name and gets its mail"
done <<'NAMES'
Johns-MacBook-Pro.local|johns-macbook-pro.local
DESKTOP-4F2K|desktop-4f2k
my_pc|my-pc
_lab|lab
José-Mac.local|jos---mac.local
plain-name|plain-name
NAMES

printf '#!/bin/sh\nexit 127\n' >"$WORK/test-bin/hostname"
[[ "$(reach host)" == "$(uname -n | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -c 'a-z0-9.\n-' '-')" ]] ||
    fail "without the hostname program: $(reach host)"
pass 'the name is found without the hostname program'

invoke init --as 'Claude.onboarding@Johns-Mac' --name claude
expect_rc 64
invoke inbox --as 'claude.onboarding@Johns-MacBook-Pro.local'
expect_rc 64
pass 'only the computer name is repaired, and only by init'

# The rule was fixed once in every script and then written again without it elsewhere. One file reads the name.
lib="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../apps/reach/lib" && pwd)"
copies="$(cd -- "$lib" && grep -lE '\$\(hostname( [|2]|\))' -- * || true)"
[[ "$copies" == reach-host.sh ]] || fail "these scripts read the computer name themselves: $copies"
pass 'one file turns the computer name into an address'
