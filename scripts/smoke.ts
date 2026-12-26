// Walks through the whole flow on the running cluster, the way two people would.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { call, k, signIn, sql, until, wallet } from './cluster.ts';

const ok = (what: string) => console.log(`  ok  ${what}`);

const [hana, sara] = await Promise.all([signIn('hana'), signIn('sara')]);
const credit = { customerId: 'cus_smoke', amountCents: 4_200, reason: 'Smoke test: parcel arrived late' };

const asked = await call(hana, 'POST', '/credits', credit, randomUUID());
assert.equal(asked.status, 201);
const { id } = asked.body.credit;
assert.equal(asked.body.credit.status, 'pending');
ok('an agent asks for $42 and it waits for a decision');

assert.equal((await call(hana, 'POST', `/credits/${id}/approve`)).status, 403);
ok('the agent can’t approve it');

assert.equal((await call(sara, 'POST', `/credits/${id}/approve`)).status, 200);
await until('the credit is paid', 30, async () => {
  return (await call(hana, 'GET', `/credits/${id}`)).body.credit.status === 'paid';
});
assert.ok((await wallet('/stats')).paid.includes(id));
ok('a team lead approves it, and the worker pays it');

const response = await fetch(`${process.env.CREDIT_DESK_URL ?? 'http://127.0.0.1:8080'}/api/me`);
assert.equal(response.status, 401);
ok('nobody gets in without signing in');

// A pod with no label the policies know. It is allowed to exist, but it can't reach the database.
const probe = `probe-${randomUUID().slice(0, 8)}`;
const reach = (host: string, port: number) =>
  `new Promise((r)=>{const s=require('net').connect(${port},'${host}');s.setTimeout(3000,()=>r('blocked'));s.on('connect',()=>r('open'));s.on('error',()=>r('blocked'))})`;
const overrides = {
  spec: {
    automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [
      {
        name: probe,
        image: 'credit-desk-standins:dev',
        args: [
          '-e',
          `Promise.all([${reach('mysql', 3306)},${reach('wallet', 80)},${reach('api', 80)}]).then((r)=>{console.log(r.join());process.exit()})`,
        ],
        securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
      },
    ],
  },
};
await k(
  'run',
  probe,
  '--image=credit-desk-standins:dev',
  '--restart=Never',
  `--overrides=${JSON.stringify(overrides)}`,
);
try {
  await until('the probe pod finishes', 60, async () => {
    return (await k('get', 'pod', probe, '-o', 'jsonpath={.status.phase}')) === 'Succeeded';
  });
  assert.equal(await k('logs', probe), 'blocked,blocked,blocked');
} finally {
  await k('delete', 'pod', probe, '--now');
}
ok('another pod can’t reach MySQL, the wallet or the API');

await assert.rejects(
  k('run', probe, '--image=credit-desk-standins:dev', '--restart=Never', '--privileged'),
  /forbidden/,
);
ok('the cluster refuses a privileged pod');

const ciphers = await sql(
  "SELECT COUNT(*) FROM performance_schema.threads WHERE PROCESSLIST_USER = 'credit_app' AND CONNECTION_TYPE <> 'SSL/TLS'",
);
assert.equal(ciphers[0]?.[0], '0');
ok('every connection to MySQL uses TLS');
