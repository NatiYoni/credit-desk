# Runbook

One section per alert in `k8s/local/monitoring/alerts.yml`. Start with the dashboard: http://localhost:3030.

```sh
alias k='kubectl --context kind-credit-desk -n credit-desk'
```

## PaymentsFallingBehind

An approved credit has waited more than two minutes. Customers are waiting for money.

1. Look at **Wallet calls**. Many `retry` results mean the wallet is slow or down. The worker keeps trying, so contact
   the wallet's team. Nothing is lost.
2. If there are few calls at all, look at the workers: `k logs -l app.kubernetes.io/name=worker --tail=50`.
3. If the calls succeed and the backlog still grows, there is more work than two workers can do:
   `k scale deployment/worker --replicas=4`. Workers share the rows safely. The next deploy sets it back to two.

## NoPaymentWorker

1. `k get pods -l app.kubernetes.io/name=worker` and `k describe pod` for the reason.
2. If it started with a release: `k rollout undo deployment/worker`.

## ApiErrors

1. `k logs -l app.kubernetes.io/name=api --tail=200 | grep '"level":50'`
2. `database unavailable` means MySQL. Check it before the API. The API recovers by itself.
3. If it started with a release: `k rollout undo deployment/api`.
4. Someone who quotes an id from an error message: `k logs -l app.kubernetes.io/name=api --tail=-1 | grep THE_ID`.

## ApiDown

1. `k get pods -l app.kubernetes.io/name=api`. With no pods at all, look at `k get events --sort-by=.lastTimestamp`.
2. Pods that run but aren't ready are waiting for MySQL or for a migration. Their log says which.

## PaymentFailed

A credit used all its attempts, or the wallet refused it.

1. On the page, choose **Failed**, then **History**. It shows what the wallet answered.
2. `wallet answered 4xx` means that the wallet refuses this customer or amount. Trying again gives the same answer until
   something changes there.
3. Otherwise a team lead presses **Try the payment again**. That is safe even if the wallet did pay: it gets the same key.

## BudgetNearlySpent

Approvals stop at 100% and work again at 00:00 UTC. If there is a reason for the high number, raise today's limit:

```sql
UPDATE budget_days SET limit_cents = 800000 WHERE day = UTC_DATE();
```

`DAILY_BUDGET_CENTS` sets the limit for days that haven't started yet.
