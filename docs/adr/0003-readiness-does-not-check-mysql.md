# ADR-0003: Readiness checks MySQL once, liveness never

**Status:** Accepted · **Date:** 2026-12-26

## Context

It is common to make `/readyz` or `/livez` run a query. All pods share one database, so when it fails, they all fail the
check at the same moment.

- If liveness checks MySQL, an outage restarts every pod, again and again, and the restarts slow the recovery.
- If readiness checks MySQL, the Service loses every pod. Callers get a connection error that says nothing.

## Decision

- **Startup:** a pod becomes ready after it has reached MySQL once and found the schema it needs. A release with a wrong
  password or a missing migration never becomes ready, so the old pods stay.
- **After that:** readiness changes only when the pod stops. During an outage the API answers `503` with `Retry-After`.
- **Liveness** asks only whether the process answers. For the worker, it asks whether its loop still turns.

## Consequences

- A pod that alone loses its connection to MySQL stays in the Service and answers 503 for its share of requests. The
  `ApiErrors` alert covers that.
- The `database-restart` drill checks that an outage restarts no API or worker pod.
