#!/usr/bin/env bash
# Releases an image: migrate the database, roll out, and go back if the new pods don't become ready.
# Usage: scripts/deploy.sh OVERLAY IMAGE, for example: scripts/deploy.sh local credit-desk:a1b2c3d
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib.sh
overlay=$1
image=$2

# The manifests say `image: credit-desk`. This puts the real one in.
render() { kubectl kustomize "k8s/$overlay/$1" | sed -E "s|^( *-? *image:) credit-desk\$|\1 $image|"; }

step "Migrating the database"
# A Job can't be changed once it exists.
k -n credit-desk delete job migrate --ignore-not-found --wait >/dev/null
render migrate | k apply -f - >/dev/null
for _ in $(seq 150); do
  state=$(k -n credit-desk get job migrate -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type} {end}')
  [[ $state == *Complete* || $state == *Failed* ]] && break
  sleep 2
done
k -n credit-desk logs -l job-name=migrate --tail=20
if [[ $state != *Complete* ]]; then
  echo "The migration didn't finish. Nothing was released." >&2
  exit 1
fi

step "Rolling out $image"
first=$(k -n credit-desk get deployment api -o name --ignore-not-found)
render app | k apply -f - >/dev/null
failed=
for name in api worker; do
  k -n credit-desk rollout status "deployment/$name" --timeout=180s || failed=1
done
if [[ -n $failed ]]; then
  echo "The new pods didn't become ready." >&2
  k -n credit-desk get pods -l 'app.kubernetes.io/name in (api, worker)' >&2
  if [[ -n $first ]]; then
    # The old pods were serving all along. The migration stays, which is why migrations have to suit the old code too.
    for name in api worker; do k -n credit-desk rollout undo "deployment/$name"; done
    for name in api worker; do k -n credit-desk rollout status "deployment/$name" --timeout=180s; done
    echo "Went back to the previous release." >&2
  fi
  exit 1
fi
