#!/usr/bin/env bash
# Checks every Kubernetes file against the schemas of the version we run, and the alert rules against their tests.
set -euo pipefail
cd "$(dirname "$0")/.."

schemas=$(mktemp -d)
trap 'rm -rf "$schemas"' EXIT

# The schemas come from GitHub, which sometimes drops a connection. Only that is tried again. An invalid file fails at once.
validate() {
  local attempt output
  for attempt in 1 2 3 4; do
    # ExternalSecret is a custom resource. Its schema isn't in the Kubernetes set.
    if output=$(kubeconform -strict -summary -cache "$schemas" -kubernetes-version 1.34.0 \
      -skip ExternalSecret,CustomResourceDefinition <<<"$1" 2>&1); then
      echo "$output"
      return
    fi
    if [[ $output != *'failed downloading schema'* || $output != *'Invalid: 0'* || $attempt == 4 ]]; then break; fi
    echo "Some schemas didn't download. Trying again in $((attempt * 5)) seconds."
    sleep $((attempt * 5))
  done
  echo "$output"
  return 1
}

for overlay in k8s/local/{infra,migrate,app,monitoring,metrics-server} k8s/aws/{migrate,app}; do
  echo "$overlay"
  manifests=$(kubectl kustomize "$overlay")
  validate "$manifests"
done

promtool() {
  docker run --rm --entrypoint promtool -v "$PWD/k8s/local/monitoring:/etc/prometheus:ro" -w /etc/prometheus prom/prometheus:v3.17.0 "$@"
}
promtool check config prometheus.yml
promtool test rules alerts.test.yml
