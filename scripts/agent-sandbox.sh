#!/usr/bin/env bash
# Sets up the user a run on the owner's Claude plan runs the agent and the target's build as:
# no sudo, and outbound traffic limited to the hosts in <hosts file> (one a line).
# usage: scripts/agent-sandbox.sh <user> <hosts file>
set -euo pipefail
user="$1"
hosts="$2"

id "$user" >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash "$user"
# Not in sudo or admin, and no sudoers entry: it can't become root or read the runner's memory.
if sudo -l -U "$user" 2>/dev/null | grep -q "may run"; then
  echo "$user can use sudo" >&2
  exit 1
fi
uid="$(id -u "$user")"

for t in iptables ip6tables; do
  sudo "$t" -A OUTPUT -o lo -m owner --uid-owner "$uid" -j ACCEPT
  sudo "$t" -A OUTPUT -m owner --uid-owner "$uid" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done
# DNS only to the configured resolvers.
for ns in $(awk '/^nameserver/ { print $2 }' /etc/resolv.conf); do
  t=iptables; [[ "$ns" == *:* ]] && t=ip6tables
  sudo "$t" -A OUTPUT -m owner --uid-owner "$uid" -d "$ns" -p udp --dport 53 -j ACCEPT
  sudo "$t" -A OUTPUT -m owner --uid-owner "$uid" -d "$ns" -p tcp --dport 53 -j ACCEPT
done
# shortcut: hosts are resolved to IPs once, here; a CDN that rotates addresses mid-run can get
# blocked. Upgrade to a DNS-aware egress proxy if that starts failing builds.
while read -r host; do
  [[ -z "$host" ]] && continue
  for ip in $(getent ahostsv4 "$host" | awk '{ print $1 }' | sort -u); do
    sudo iptables -A OUTPUT -m owner --uid-owner "$uid" -d "$ip" -p tcp -m multiport --dports 80,443 -j ACCEPT
  done
  for ip in $(getent ahostsv6 "$host" | awk '$1 ~ /:/ { print $1 }' | sort -u); do
    sudo ip6tables -A OUTPUT -m owner --uid-owner "$uid" -d "$ip" -p tcp -m multiport --dports 80,443 -j ACCEPT
  done
done < "$hosts"
sudo iptables -A OUTPUT -m owner --uid-owner "$uid" -j REJECT
sudo ip6tables -A OUTPUT -m owner --uid-owner "$uid" -j REJECT
echo "sandbox ready for $user"
