# What Credit Desk promises

Each rule names the code that keeps it and the test that fails without it.

|         | Rule                                                                                                                  | Code                                                            | Test                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------- |
| **R1**  | Who you are comes only from a token the identity provider signed.                                                     | `src/auth.ts`                                                   | `test/unit/auth.test.ts`                                          |
| **R2**  | Nobody decides their own request.                                                                                     | `lockForDecision` in `src/credits.ts`, and a check in the table | `R2` in `test/integration/credits.test.ts`                        |
| **R3**  | Amounts are whole cents. Small ones are approved by policy, larger ones wait for a team lead, and there is a maximum. | `src/app.ts`, `request` in `src/credits.ts`                     | `R3` in `test/unit/app.test.ts` and `credits.test.ts`             |
| **R4**  | A day's approvals never exceed the budget, however many arrive at once.                                               | `spendBudget` in `src/credits.ts`, and a check in the table     | `R4` in `credits.test.ts`: 40 approvals at once, room for 25      |
| **R5**  | The same request sent twice creates one credit.                                                                       | Unique key on `credits`, `request` in `src/credits.ts`          | `R5` in `credits.test.ts`: 20 copies at once                      |
| **R6**  | An approved credit reaches the wallet, and a repeat is recognisable.                                                  | `outbox` table, `src/deliver.ts`, `src/wallet.ts`               | `R6` in `test/integration/delivery.test.ts`, `worker-crash` drill |
| **R7**  | Attempts are limited. After the last one a person decides, and the budget stays reserved.                             | `record` in `src/deliver.ts`, `retry` in `src/credits.ts`       | `R7` in `delivery.test.ts`                                        |
| **R8**  | Each change has an audit row, and the service can't edit or delete it.                                                | `audit` in `src/credits.ts`, `GRANTS` in `src/migrate.ts`       | `R8` in `credits.test.ts`                                         |
| **R9**  | Bodies, lists, connections and waits have limits.                                                                     | `src/app.ts`, `src/db.ts`, `src/config.ts`                      | `R9` in `test/unit/app.test.ts`                                   |
| **R10** | A release or node maintenance is invisible to the people using the tool.                                              | `src/api.ts`, `k8s/base/app/api.yaml`                           | `rollout`, `bad-release` and `node-drain` drills                  |

## What R6 doesn't promise

A credit is paid once **if the wallet honours the idempotency key**. The worker can always die after the wallet paid
and before the answer was stored, so it has to ask again. No design on this side alone can avoid that.
[ADR-0002](adr/0002-outbox-in-mysql.md) has the details.
