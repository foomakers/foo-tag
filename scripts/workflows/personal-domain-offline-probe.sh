#!/usr/bin/env bash
# Explicitly offline Linux native-domain test; caller must already have a local Node image.
set -euo pipefail
image=${1:-}
if [[ ! "$image" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'Usage: personal-domain-offline-probe.sh <local Node image ID sha256:...>' >&2
  exit 2
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
docker image inspect "$image" >/dev/null
scratch=$(mktemp -d "$root/../.footag-domain-probe.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
chmod 755 "$scratch"
cp "$root/packages/execution/dist/personal-subscriptions/native-domain-supervisor.js" "$scratch/"
cp "$root/packages/execution/dist/personal-subscriptions/private-child.js" "$scratch/"
cp "$root/packages/execution/scripts/personal-domain-offline-probe.mjs" "$scratch/probe.mjs"
printf '{"type":"module"}\n' > "$scratch/package.json"
# No workspace, credential, Docker or provider egress mounts. Only synthetic probe code.
docker run --rm --pull=never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user 10001:10001 --pids-limit 64 --memory 256m --cpus 1 \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 -e AMBIENT_SECRET=synthetic-ambient \
  --mount "type=bind,src=$scratch,dst=/probe,readonly" "$image" node /probe/probe.mjs
