#!/usr/bin/env bash
# Checks every Kubernetes file against the schemas of the version we run, and the alert rules against their tests.
set -euo pipefail
cd "$(dirname "$0")/.."

for overlay in k8s/local/{infra,migrate,app,monitoring,metrics-server} k8s/aws/{migrate,app}; do
  echo "$overlay"
  # ExternalSecret is a custom resource. Its schema isn't in the Kubernetes set.
  kubectl kustomize "$overlay" | kubeconform -strict -summary -kubernetes-version 1.34.0 -skip ExternalSecret,CustomResourceDefinition
done

promtool() {
  docker run --rm --entrypoint promtool -v "$PWD/k8s/local/monitoring:/etc/prometheus:ro" -w /etc/prometheus prom/prometheus:v3.17.0 "$@"
}
promtool check config prometheus.yml
promtool test rules alerts.test.yml
