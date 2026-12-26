# Credit Desk

**An internal support tool, taken from a rough prototype to a service that runs on Kubernetes.**

[![CI](https://github.com/NatiYoni/credit-desk/actions/workflows/ci.yml/badge.svg)](https://github.com/NatiYoni/credit-desk/actions/workflows/ci.yml)

Support agents give customers a small credit when something went wrong. Small ones are approved at once, larger ones need
a team lead, and a daily budget limits the total. The first version is the kind of tool someone builds in an afternoon.
This repository shows what it took to trust it with money: the faults, a test for each, and a cluster that gets broken on
purpose while people use it.

![A team lead's page: two credits wait for a decision, with buttons to approve or reject them](docs/page.png)

## What ran, and what didn't

- **Ran:** everything in `k8s/local`, on a three-node cluster on one machine ([kind](https://kind.sigs.k8s.io)). CI
  creates that cluster, deploys to it and runs the drills below on every push.
- **Never ran on AWS:** `infra/aws` (Terraform for EKS, RDS and ECR) and `k8s/aws`. No AWS account was used. Terraform
  plans them against a mocked provider, and the manifests are checked against the Kubernetes schemas. That shows the files
  are consistent. It doesn't show that AWS would accept them.
- **Stand-ins:** company sign-in and the wallet are small fakes in `dev/`. They aren't in the production image, and CI
  checks that.
- It has never had real users or real money.

## The prototype

[`prototype/server.js`](prototype/server.js) is 75 lines and works in a demo. It was written for this project,
with faults that are common in quick internal tools. [`test/hardening`](test/hardening/prototype.test.ts) runs the same situation
against both versions:

| What happens | Prototype | Credit Desk |
|---|---|---|
| Someone clicks twice | Pays twice | Pays once |
| Two approvals arrive together, with budget left for one | Pays both | Refuses the second |
| Someone approves their own request | Works, by typing another name | Refused. The name comes from a signed token |
| The wallet is down | Says "paid" and pays nothing | Keeps the credit and pays it later |
| A reason contains an apostrophe | The whole tool stops | It is text |
| A reason contains SQL or HTML | It runs | It is text |

## How it works

```mermaid
flowchart LR
  B[Browser] --> S[Company sign-in]
  S -- signed token --> A[API<br/>2 to 6 pods]
  A -- "credit + budget + outbox<br/>in one transaction" --> M[(MySQL)]
  W[Worker<br/>2 pods] -- "claim: SKIP LOCKED + lease" --> M
  W -- "pay, with an idempotency key" --> P[Wallet]
  J[Migration job] -- before each release --> M
```

TypeScript on Node.js 24, Fastify and MySQL 8.4, without an ORM, because the locking is the point. The page is plain
HTML, CSS and JavaScript. The ten rules it keeps, each with its code and its test, are in **[docs/rules.md](docs/rules.md)**.

On Kubernetes:

- A release migrates the database first, then replaces pods one at a time. If the new pods don't become ready, the script
  goes back.
- Pods run without root, without Linux capabilities and with a read-only disk. The namespace refuses anything else.
- Network policies deny all traffic that isn't listed. Only the worker can reach the wallet, and only it has the token.
- The service's database user can't change the schema, and it can't edit the audit log.
- Every connection to MySQL uses TLS, and the server's certificate is checked.

## Breaking it on purpose

`make drills` sends 40 requests a second and breaks something meanwhile. Afterwards it compares three lists: what callers
were told, what MySQL has and what the wallet paid.

| What was done | Requests | Failed on the first try | Lost | Paid twice | Notes |
|---|---|---|---|---|---|
| Restart every API pod, one after another | 796 | none | 0 | 0 | |
| Release a version that can’t reach the database | 866 | none | 0 | 0 | 2 of 2 old pods kept serving. The new one never became ready. |
| Kill one API process (kill -9) | 344 | 1 x 502 | 0 | 0 | Two pods were ready again 2 s after Kubernetes noticed. |
| Kill both workers in the middle of payments, twice, with a slow wallet that loses 30% of its answers | 1741 | none | 0 | 0 | The wallet was asked again for 20 credits it had already paid. |
| Kill MySQL (kill -9) | 574 | 257 x 503 | 0 | 0 | MySQL was back after 8 s. API and worker restarts: 0. |
| Empty a node for maintenance | 590 | none | 0 | 0 | 2 pods moved to other nodes. |
| Thirty people reload the list without a pause for 90 seconds | 3750 | none | 0 | 0 | Went from 2 to 6 API pods. |

The `503` answers are honest: the service says it can't save the credit now. The `502` was a request inside the API process
when it was killed. The caller asked again with the same key, as the page does when you press the button again, so each of
those requests also ended as one credit. All rows are from [one CI run](https://github.com/NatiYoni/credit-desk/actions/runs/51916590842)
on 26 December 2026.

![Grafana dashboard during the drills](docs/dashboard.png)

## Three bugs this found

- **Approvals at the same moment failed.** With 40 at once, most answered 500. `INSERT IGNORE` takes a shared lock on a row
  that exists, so two transactions could both hold one and both wait for the exclusive lock. MySQL recorded 72 deadlocks in
  that one test. The fix is one statement, in `spendBudget` in [`src/credits.ts`](src/credits.ts).
- **The migration job could fail on a healthy cluster.** It connected in the first moments of the pod's life, before the
  network policy that lets it through was in force. Now it keeps trying for a minute, and the Job then starts a new pod.
  CI needed that second pod.
- **MySQL started without TLS, on the CI machine only.** That machine has an AppArmor profile for its own MySQL. It also
  applied inside the cluster and hid the certificates. MySQL still reported ready, but the service refused to connect
  without TLS, so the release stopped.

## Run it

You need Docker, [kind](https://kind.sigs.k8s.io), kubectl, Node.js 24 and about 6 GB of free memory.

```sh
npm ci
make cluster deploy     # about 5 minutes the first time
make smoke              # walks through the whole flow
```

If the migration says `Server does not support secure connection`, MySQL is probably installed on your machine as well, and
its AppArmor profile also applies inside kind. `sudo apparmor_parser -R /etc/apparmor.d/usr.sbin.mysqld` removes it until
the next restart.

Then open http://localhost:8080. Sign in as `hana` to ask for a credit, and as `sara` to approve it. Grafana is at
http://localhost:3030. `make clean` removes everything.

`make check` needs only Node.js. `make test` also needs Docker.

## Limits

- One MySQL pod without a backup, on the local cluster. `infra/aws` describes RDS with a standby.
- The budget is one number for the whole company, and it resets at 00:00 UTC.
- Rolling back doesn't undo a migration. Migrations have to suit the previous release too.
- Alerts show in Prometheus. Nothing sends them to a person.
- Images are deployed by tag and aren't signed.

## Documents

[Rules](docs/rules.md) · [Runbook](docs/runbook.md) · Decisions: [Kubernetes](docs/adr/0001-kubernetes-for-a-small-service.md),
[outbox](docs/adr/0002-outbox-in-mysql.md), [health checks](docs/adr/0003-readiness-does-not-check-mysql.md) ·
[AWS overlay](k8s/aws/README.md) · [How changes are made](CONTRIBUTING.md)
