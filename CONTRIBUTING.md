# How we work on Credit Desk

These rules keep `main` releasable and make every change easy to review, even when one person does all of the work.

## 1. Every change has a key

- Work starts from a GitHub issue. Its key is `CD-<issue number>`. A small change with no issue uses its PR number.
- Branch: `CD-<n>-<short-slug>`, for example `CD-12-budget-per-team`.
- One concern per branch. A second problem gets a second issue.

## 2. Commit and PR titles say what changed for the user

Format: `CD-<n> <type>(<scope>): <outcome in plain words>`

- `type` is one of `feat`, `fix`, `test`, `perf`, `refactor`, `docs`, `ci`, `chore`.
- `scope` is the area: `api`, `worker`, `db`, `web`, `k8s`, `aws`, `ci`, `docs`.
- Describe the outcome, not the mechanism. Good: `CD-14 fix(api): simultaneous approvals no longer fail`.
  Weak: `CD-14 fix(api): change INSERT statement`.

## 3. Pull requests

Every change after the first import lands through a PR, and CI must be green before merge. The description follows
[the template](.github/pull_request_template.md). If you made an assumption, say so in the PR.

## 4. Checks

```sh
make check       # lint, types and unit tests, no services needed
make test        # every test against a real MySQL, with the coverage floor
make manifests   # Kubernetes schemas and alert rule tests
make terraform   # AWS files, planned against a mocked provider
make cluster deploy smoke drills   # the real thing, on a local cluster
```

- The database's locking is what the integration tests check, so MySQL is never mocked.
- Coverage floor: 90% of lines, 80% of branches. Raise it when you can. Never lower it to get green.
- A bug fix comes with a test that failed before the fix.
- Never skip, disable or loosen a test to make CI pass.

## 5. Rules are numbered

What Credit Desk promises is listed as **R1, R2, …** in [docs/rules.md](docs/rules.md). Code that keeps a rule names it
in a comment, and each rule points at its code and its test. A PR that changes a rule updates that table.

## 6. Design decisions are written down

A decision that is expensive to reverse gets an ADR in [`docs/adr/`](docs/adr): context, decision, alternatives,
consequences. Change a decision with a new ADR that replaces the old one.

## 7. Defaults that are not up for debate

- MySQL is the source of truth. Idempotency and the budget are held by the database, not by memory.
- Everything is bounded: bodies, lists, retries, timeouts, connections and shutdown.
- Secrets are mounted as files, never logged and never committed.
- A migration has to work with the previous release too, because both run during a rollout.
- An alert pages when customers wait, not only when something is down.
