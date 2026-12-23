#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Dedicated control entrypoint requires root initialization.' >&2; exit 1; }
[[ -n ${TEE_CONTROL_BOOTSTRAP:-} && -n ${TEE_BOOTSTRAP_ID:-} ]] || { echo 'Control awaits sealed bootstrap.' >&2; exit 1; }
# Node validates the explicit backup backend before identity/account effects.
# Directory mode requires a real separate mount; S3 mode never creates a substitute.
install -d -m 0700 -o 1000 -g 1000 /dstack/persistent/tee-agents-control
control_dstack_group=$(stat -c '%g' /var/run/dstack.sock)
[[ $control_dstack_group =~ ^[0-9]+$ ]] || exit 1
exec setpriv --reuid=1000 --regid=1000 --groups="$control_dstack_group" --no-new-privs \
  node /opt/tee-agents/src/services/control-env.ts
