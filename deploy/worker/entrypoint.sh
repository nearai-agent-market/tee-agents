#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Dedicated worker entrypoint requires root initialization.' >&2; exit 1; }
# Empty initial environment is expected; stay unavailable until post-commit bootstrap.
[[ -n ${TEE_WORKER_BOOTSTRAP:-} && -n ${TEE_BOOTSTRAP_ID:-} ]] || { echo 'Worker awaits sealed bootstrap.' >&2; exit 1; }
/opt/tee-agents/bin/init-worker-network
# dstack's encrypted persistent data, bound at the identical host/container path.
install -d -m 0700 -o 1000 -g 1000 /dstack/persistent/tee-agents-worker
worker_docker_group=$(stat -c '%g' /var/run/docker.sock)
[[ $worker_docker_group =~ ^[0-9]+$ ]] || exit 1
exec setpriv --reuid=1000 --regid=1000 --groups="$worker_docker_group" --no-new-privs \
  node /opt/tee-agents/src/services/worker-env.ts
