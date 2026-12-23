#!/usr/bin/env bash
# Run inside the dedicated worker CVM before the supervisor or any agent starts.
# This owns one bridge and two scoped firewall chains, never a global firewall policy.
set -euo pipefail
[[ $(id -u) == 0 && -S /var/run/dstack.sock ]] || { echo 'Dedicated dstack guest and root network initialization required.' >&2; exit 1; }
network=tee-runtime
bridge=tee-agent0
gateway=172.30.0.1
subnet=172.30.0.0/29
relay_port=4301
input_chain=TEE_AGENT_INPUT
forward_chain=TEE_AGENT_FORWARD
docker_local=(docker --host=unix:///var/run/docker.sock)
if ! "${docker_local[@]}" network inspect "$network" >/dev/null 2>&1; then
  "${docker_local[@]}" network create --driver bridge --internal --ipv6=false \
    --subnet "$subnet" --gateway "$gateway" \
    --opt "com.docker.network.bridge.name=$bridge" \
    --opt com.docker.network.bridge.enable_icc=false \
    --label io.tee-agents.network=exclusive-worker-v1 "$network" >/dev/null
fi
[[ $("${docker_local[@]}" network inspect --format '{{.Internal}} {{.EnableIPv6}} {{index .Options "com.docker.network.bridge.name"}} {{index .Options "com.docker.network.bridge.enable_icc"}} {{index .Labels "io.tee-agents.network"}} {{len .Containers}}' "$network") == 'true false tee-agent0 false exclusive-worker-v1 0' ]] || { echo 'Worker network is not an empty owned boundary; preserve it for recovery.' >&2; exit 1; }
[[ $("${docker_local[@]}" network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{end}}' "$network") == "$subnet $gateway" ]] || exit 1
# Assemble deny-by-default chains before attaching them. Existing chains are checked,
# never flushed; partial or conflicting state prevents worker readiness.
if ! iptables -w 5 -S "$input_chain" >/dev/null 2>&1; then
  iptables -w 5 -N "$input_chain"
  iptables -w 5 -A "$input_chain" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -w 5 -A "$input_chain" -p tcp -d "$gateway" --dport "$relay_port" -j ACCEPT
  iptables -w 5 -A "$input_chain" -j DROP
fi
iptables -w 5 -C "$input_chain" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -w 5 -C "$input_chain" -p tcp -d "$gateway" --dport "$relay_port" -j ACCEPT
iptables -w 5 -C "$input_chain" -j DROP
[[ $(iptables -w 5 -S "$input_chain" | wc -l) == 4 ]] || exit 1
if ! iptables -w 5 -S "$forward_chain" >/dev/null 2>&1; then
  iptables -w 5 -N "$forward_chain"
  iptables -w 5 -A "$forward_chain" -j DROP
fi
iptables -w 5 -C "$forward_chain" -j DROP
[[ $(iptables -w 5 -S "$forward_chain" | wc -l) == 2 ]] || exit 1
for pair in "INPUT:$input_chain" "FORWARD:$forward_chain"; do
  parent=${pair%%:*}
  target=${pair#*:}
  if ! iptables -w 5 -C "$parent" -i "$bridge" -j "$target" >/dev/null 2>&1; then
    iptables -w 5 -I "$parent" 1 -i "$bridge" -j "$target"
  fi
  # Earlier rules must not silently bypass our boundary.
  [[ $(iptables -w 5 -S "$parent" | sed -n '2p') == "-A $parent -i $bridge -j $target" ]] || exit 1
done
printf '%s\n' 'Exclusive worker IPv4 network configured; runtime must disable IPv6 and external DNS.'
