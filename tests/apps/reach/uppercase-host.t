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

# A macOS host name carries a .local suffix; keep it uppercase to prove CLI input is canonicalized.
cat >"$WORK/test-bin/hostname" <<'SH'
#!/bin/sh
printf 'DESKTOP-80GVCVB.local\n'
SH
chmod +x "$WORK/test-bin/hostname"

invoke init --as "claude.onboarding@DESKTOP-80GVCVB.local" --name Claude
expect_rc 0
[[ -f "$STATE/claude.onboarding@desktop-80gvcvb.local/seat.json" ]] ||
    fail 'mixed-case host init did not create the lowercase seat'
[[ -z "$(LC_ALL=C find "$STATE" -mindepth 1 -maxdepth 1 -type d -name '*[[:upper:]]*')" ]] ||
    fail "an uppercase directory was created: $(ls "$STATE")"
invoke inbox --as "claude.onboarding@DESKTOP-80GVCVB.LOCAL"
expect_rc 0
invoke notify --as "claude.onboarding@DESKTOP-80GVCVB.local" --type routine --subject 'mixed host notice'
expect_rc 0
grep -rFqs 'From: Reach <claude.onboarding@desktop-80gvcvb.local>' "$STATE/developer.human@desktop-80gvcvb.local" ||
    fail 'notify --as did not use the lowercased sender'
invoke init --as "Claude.Onboarding@DESKTOP-80GVCVB.local" --name Claude
((RC != 0)) || fail 'init accepted uppercase in the local part'
pass 'a mixed-case host on the command line is lowercased and an uppercase local part is refused'
