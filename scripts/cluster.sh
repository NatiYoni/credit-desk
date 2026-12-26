#!/usr/bin/env bash
# Creates the local cluster and what a company would already have: MySQL, sign-in, a wallet and monitoring.
# Safe to run again. Remove everything with: kind delete cluster --name credit-desk
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib.sh

# Kubernetes 1.34. The image is the one the drills in docs/drills.md ran on.
NODE_IMAGE=${NODE_IMAGE:-kindest/node:v1.34.11}
KIND_CONFIG=${KIND_CONFIG:-k8s/local/kind.yaml}

if ! kind get clusters 2>/dev/null | grep -qx credit-desk; then
  kind create cluster --config "$KIND_CONFIG" --image "$NODE_IMAGE" --wait 120s
fi

step "Building the stand-ins for sign-in and the wallet"
docker build -q --target dev -t credit-desk-standins:dev . >/dev/null
load_image credit-desk-standins:dev

step "Creating secrets"
k apply -f k8s/local/infra/namespace.yaml >/dev/null
# Random, made once per cluster, and never written to the repository.
if ! k -n credit-desk get secret credit-desk-db >/dev/null 2>&1; then
  certs=$(mktemp -d)
  trap 'rm -rf "$certs"' EXIT
  scripts/dev-certs.sh "$certs"
  k -n credit-desk create secret generic mysql-certs --from-file="$certs"
  k -n credit-desk create configmap credit-desk-db-ca --from-file="$certs/ca.pem"
  k -n credit-desk create secret generic credit-desk-db-admin \
    --from-literal=username=root --from-literal=password="$(openssl rand -hex 24)"
  k -n credit-desk create secret generic credit-desk-wallet --from-literal=token="$(openssl rand -hex 24)"
  k -n credit-desk create secret generic credit-desk-db --from-literal=password="$(openssl rand -hex 24)"
fi

step "Starting MySQL, sign-in, the wallet and monitoring"
k apply -k k8s/local/infra >/dev/null
k apply -k k8s/local/monitoring >/dev/null
k apply -k k8s/local/metrics-server >/dev/null
k -n credit-desk rollout status statefulset/mysql --timeout=300s
k -n credit-desk rollout status deployment/gateway --timeout=120s
k -n credit-desk rollout status deployment/wallet --timeout=120s
