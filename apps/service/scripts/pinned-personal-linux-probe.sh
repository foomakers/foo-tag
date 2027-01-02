#!/usr/bin/env bash
set -euo pipefail

# Use a disposable Linux Docker VM. Image IDs must be from verified, stock provider binaries.
[[ $(uname -s) == Linux && $(id -u) != 0 ]]
[[ $# == 5 && $2 =~ ^sha256:[0-9a-f]{64}$ && $3 =~ ^sha256:[0-9a-f]{64}$ ]]
node=$1
native=$2
workspace=$3
cert=$4
key=$5
project=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
probe=$project/apps/service/scripts/shared-personal-linux-probe.mjs
fixture=$project/packages/execution/scripts/fixtures/shared-personal
uid=$(id -u)
gid=$(id -g)

sudo test ! -e /run/foo-tag-personal
host_ca=$(sha256sum < "$cert")
image_ca=$(docker --host unix:///var/run/docker.sock run --rm --pull=never --network none \
  --read-only --user "$uid:$gid" --entrypoint /usr/bin/sha256sum "$native" \
  /etc/ssl/certs/ca-certificates.crt)
[[ ${host_ca%% *} == "${image_ca%% *}" ]]
env -i "$node" "$project/packages/execution/scripts/pinned-claude-linux-probe.mjs" "$native" --with-codex
root=$(mktemp -d /tmp/ft-shared-broker.XXXXXX)
socket_root=
session=
members=
cleanup() {
  if [[ -n $session ]]; then
    sudo kill "$session" 2>/dev/null || true
    wait "$session" || true
  fi
  if mountpoint -q "$root/alias"; then sudo umount "$root/alias"; fi
  sudo rm -rf -- "$root" ${socket_root:+"$socket_root"} ${members:+"$members"}
}
trap cleanup EXIT
socket_root=$(sudo mktemp -d /run/ft-shared-root-sock.XXXXXX)
sudo chmod 755 "$socket_root"
socket=$socket_root/broker.sock
sudo mkdir -m 755 /run/foo-tag-personal
members=/run/foo-tag-personal
sudo mkdir -m 755 "$members/members"
sudo install -d -o 27501 -g "$gid" -m 2710 "$members/members/27501"
chmod 755 "$root"
install -d -m 700 "$root/homes" "$root/state"
install -m 600 "$cert" "$root/fixture.crt"
install -m 600 "$key" "$root/fixture.key"
sudo mkdir "$root/repo" "$root/alias" "$root/repo/nested"
sudo chown 10001:10001 "$root/repo"
touch "$root/canary"

for source in "$root/repo" "$root/repo/nested"; do
  sudo mount --bind "$source" "$root/alias"
  env -i "$node" "$probe" alias "$root" "$socket" "$native" "$workspace" pinned
  sudo umount "$root/alias"
done
for mode in disabled enabled; do
  sudo /usr/bin/python3 -I "$fixture/root-socket-probe.py" \
    "$node" "$probe" "$root" "$socket" "$native" "$workspace" "$uid" "$gid" "$mode" pinned &
  session=$!
  for attempt in {1..60}; do
    sudo test -S "$socket" && break
    sleep 0.1
  done
  control=control
  if [[ $mode == disabled ]]; then control=disabled-control; fi
  sudo env -i "$node" "$probe" "$control" "$root" "$socket" "$native" "$workspace" pinned
  sudo kill "$session"
  wait "$session"
  session=
  sudo unlink "$socket"
done
