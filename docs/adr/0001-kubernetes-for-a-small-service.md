# ADR-0001: Run on Kubernetes

**Status:** Accepted · **Date:** 2026-12-26

## Context

Credit Desk is one API, one worker and a migration. A single container host could run that. It handles money, so a
release or a dead machine should not stop it.

## Decision

Kubernetes, with plain manifests and Kustomize overlays: `k8s/base` for what is true everywhere, `k8s/local` and
`k8s/aws` for the differences.

- The API, the worker and the migration are one image with different commands. They are tested and released together.
- The migration is a Job that `scripts/deploy.sh` waits for before it rolls anything out.
- The namespace enforces the `restricted` pod security level, and network policies deny everything not listed.

## Alternatives considered

- **ECS on Fargate.** Less to operate, and the better choice for a team that runs only this. Kubernetes makes sense where
  a company already runs a cluster, which is the situation this project assumes.
- **Helm.** Useful for software that others install with their own settings. With two environments, templates would hide
  the YAML without saving any.
- **Migrating in an init container.** Every pod would try, on every restart, with rights to change the schema.

## Consequences

- A cluster is a lot of machinery for a tool this small. It pays off only when several services share it.
- Old and new pods run side by side during a rollout, so each migration has to work with both.
- Deploys go through a script, not GitOps. Argo CD would be the next step with more than one service.
