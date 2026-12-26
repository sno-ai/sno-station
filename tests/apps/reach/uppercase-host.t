#!/usr/bin/env bash
# A fresh Windows (WSL) machine is named like DESKTOP-80GVCVB.local, while Reach
# addresses are lowercase. The machine's own lowercase address must count as
# local: init and send deliver here without ssh, and the addresses Reach builds
# for itself (developer and notice seats) are the valid lowercase ones.
set -Eeuo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/test-lib.sh"
export SNO_PROFILE_DIR="$WORK/profile"
cat >"$WORK/test-bin/hostname" <<'SH'
#!/bin/sh
printf 'DESKTOP-80GVCVB.local\n'
SH
cat >"$WORK/test-bin/ssh" <<SH
#!/bin/sh
printf 'ssh %s\n' "\$*" >>"$WORK/ssh-calls"
exit 255
SH
chmod +x "$WORK/test-bin/hostname" "$WORK/test-bin/ssh"
host=desktop-80gvcvb.local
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
[[ -z "$(find "$STATE" -maxdepth 1 -name '*@DESKTOP-80GVCVB.local')" ]] || fail 'an uppercase seat was created'
pass 'notify builds lowercase developer and notice addresses'

mixed=claude.onboarding@DESKTOP-80GVCVB.local
claude=claude.onboarding@desktop-80gvcvb.local
invoke init --as "$mixed" --name Claude
expect_rc 0
[[ -f "$STATE/$claude/seat.json" ]] || fail 'missing lowercase seat'
[[ -z "$(find "$STATE" -mindepth 1 -maxdepth 1 -type d -name '*[A-Z]*')" ]] || fail 'uppercase directory'
pass 'init stores only lowercase computer names'

invoke inbox --as claude.onboarding@DESKTOP-80GVCVB.LOCAL
expect_rc 0
invoke log --as "$mixed"
expect_rc 0
invoke sent --as "$mixed"
expect_rc 0
pass 'inbox, log and sent open the lowercase mailbox'

invoke notify --as "$mixed" --type routine --subject 'mixed host notice'
expect_rc 0
notice="$(grep -rl 'mixed host notice' "$STATE/developer.human@$host"/{new,cur})"
has "$notice" 'From: Reach <claude.onboarding@desktop-80gvcvb.local>'
pass 'notify writes the lowercase sender'

invoke init --as Claude.Onboarding@DESKTOP-80GVCVB.local --name Claude
expect_rc 64
invoke inbox --as Claude.onboarding@Johns-Mac
expect_rc 64
has "$WORK/err" 'Claude.onboarding@Johns-Mac'
pass 'uppercase role or seat is refused with the original address'

register "$claude" >/dev/null
card "waiting@$host" "$john" "$claude" decision waiting >"$WORK/card"
reach send --as "$john" --no-ring <"$WORK/card" >/dev/null

# The shared reach function deliberately clears the caller environment.
(
    # invoke in test-lib.sh calls this function.
    # shellcheck disable=SC2317
    reach() { HOME="$TEST_HOME" SNO_REACH_ROOT="$STATE" SNO_REACH_ADDR="$mixed" "$REACH" "$@"; }
    invoke inbox
    expect_rc 0
    pass 'inbox reads a mixed-case host from the environment'
    invoke sent
    expect_rc 64
    invoke sent --as ''
    expect_rc 64
    pass 'sent requires an explicit nonempty address'
    invoke whoami
    expect_rc 0
    [[ "$(<"$WORK/out")" == claude.onboarding@desktop-80gvcvb.local ]] || fail "whoami printed $(cat "$WORK/out")"
    pass 'whoami prints the lowercase address'
    invoke pickup
    expect_rc 0
    has "$WORK/out" 'Subject: [DECISION] waiting@desktop-80gvcvb.local'
    pass 'pickup offers the waiting card from the lowercase mailbox'
    invoke call john.agent@DESKTOP-80GVCVB.local 'mixed host call' --timeout 1 --every 1
    expect_rc 5
    has "$WORK/err" stored
    mail="$(grep -rl 'mixed host call' "$STATE/$john/new")"
    has "$mail" 'From: Caller <claude.onboarding@desktop-80gvcvb.local>'
    pass 'call stores mail even without a registered terminal'
)

invoke __ring-card invalid "$john" "$(message_path "$mary" "case-1@$host")"
expect_rc 64
pass 'ring rejects an invalid recipient'

card "mixed@$host" "$claude" "$mary" question mixed >"$WORK/question"
invoke send --as "$mixed" --no-ring <"$WORK/question"
expect_rc 0
original="$(message_path "$mary" "mixed@$host")"
invoke reply --as mary.agent@DESKTOP-80GVCVB.local --card "$original" --state accepted <<<'accepted'
expect_rc 0
invoke reply --as mary.agent@DESKTOP-80GVCVB.local --card "$original" --state completed <<<'mixed host answer'
expect_rc 0
invoke wait --as "$mixed" --reply-to "<mixed@$host>" --from mary.agent@DESKTOP-80GVCVB.local --timeout 0
expect_rc 0
has "$(<"$WORK/out")" 'mixed host answer'
pass 'reply and wait match the lowercase sender'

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
pass 'init keeps the role lowercase'

# The rule was fixed once in every script and then written again without it elsewhere. One file reads the name.
lib="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../apps/reach/lib" && pwd)"
copies="$(cd -- "$lib" && grep -lE '\$\(hostname( [|2]|\))' -- * || true)"
[[ "$copies" == reach-host.sh ]] || fail "these scripts read the computer name themselves: $copies"
pass 'one file turns the computer name into an address'
