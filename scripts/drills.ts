// Breaks the running cluster on purpose while people use it, and counts what was lost or paid twice.
// Usage: node scripts/drills.ts [name ...]    With no names, runs them all. Needs `make cluster deploy` first.
import { randomUUID } from 'node:crypto';
import { call, crash, k, readyPods, signIn, sleep, sql, until, wallet } from './cluster.ts';

const RATE = 40; // requests per second

interface Load {
  /** Requests answered with a credit on the first try, and those that weren't. */
  sent: number;
  failed: Map<string, number>;
  slowestMs: number;
  /** Key to credit id, for every request that got an answer in the end. */
  credits: Map<string, string>;
  stop: () => Promise<void>;
}

/** People asking for one-cent credits at a steady rate. A failed request is sent again with the same key, as the page does. */
function startLoad(cookie: string): Load {
  const load: Load = { sent: 0, failed: new Map(), slowestMs: 0, credits: new Map(), stop };
  const running = new Set<Promise<void>>();
  const timer = setInterval(() => {
    const one = send().finally(() => running.delete(one));
    running.add(one);
  }, 1000 / RATE);

  async function send() {
    const key = randomUUID();
    const body = { customerId: 'cus_drill', amountCents: 1, reason: 'Drill: parcel arrived late' };
    load.sent++;
    for (let attempt = 1; attempt <= 60; attempt++) {
      const start = Date.now();
      const answer = await call(cookie, 'POST', '/credits', body, key).catch((error: Error) => ({
        status: error.name === 'TimeoutError' ? 'timeout' : 'no connection',
        body: null,
      }));
      if (attempt === 1) load.slowestMs = Math.max(load.slowestMs, Date.now() - start);
      if (answer.status === 200 || answer.status === 201) {
        load.credits.set(key, answer.body.credit.id);
        return;
      }
      if (attempt === 1) load.failed.set(String(answer.status), (load.failed.get(String(answer.status)) ?? 0) + 1);
      await sleep(1_000);
    }
  }
  async function stop() {
    clearInterval(timer);
    await Promise.all(running);
  }
  return load;
}

const restarts = async (app: string) => {
  const path = '{.items[*].status.containerStatuses[*].restartCount}';
  const out = await k('get', 'pods', '-l', `app.kubernetes.io/name=${app}`, '-o', `jsonpath=${path}`);
  return out.split(' ').reduce((total, n) => total + Number(n), 0);
};
const rolledOut = (app: string) => k('rollout', 'status', `deployment/${app}`, '--timeout=120s');
const nodeOf = (pod: string) => k('get', 'pod', pod, '-o', 'jsonpath={.spec.nodeName}');

/** Many people refreshing the list at once, which is the most expensive thing the page does. */
async function readHeavily(seconds: number): Promise<void> {
  const cookie = await signIn('hana');
  const end = Date.now() + seconds * 1000;
  const reader = async () => {
    while (Date.now() < end) await call(cookie, 'GET', '/credits?limit=100').catch(() => sleep(100));
  };
  await Promise.all(Array.from({ length: 30 }, reader));
}

type Notes = string[];
const drills: Record<string, { title: string; run: () => Promise<Notes> }> = {
  rollout: {
    title: 'Restart every API pod, one after another',
    async run() {
      await k('rollout', 'restart', 'deployment/api');
      await rolledOut('api');
      return [];
    },
  },
  'bad-release': {
    title: 'Release a version that can’t reach the database',
    async run() {
      const before = await readyPods('api');
      await k('set', 'env', 'deployment/api', 'DB_HOST=wrong-host');
      await sleep(15_000);
      const still = (await readyPods('api')).filter((pod) => before.includes(pod));
      await k('rollout', 'undo', 'deployment/api');
      await rolledOut('api');
      return [`${still.length} of ${before.length} old pods kept serving. The new one never became ready.`];
    },
  },
  'api-crash': {
    title: 'Kill one API process (kill -9)',
    async run() {
      const [pod] = await readyPods('api');
      await crash(String(pod));
      await until('Kubernetes notices', 30, async () => (await readyPods('api')).length < 2);
      const ms = await until('two API pods are ready', 60, async () => (await readyPods('api')).length >= 2);
      return [`Two pods were ready again ${(ms / 1000).toFixed(0)} s after Kubernetes noticed.`];
    },
  },
  'worker-crash': {
    title: 'Kill both workers in the middle of payments, twice, with a slow wallet that loses 30% of its answers',
    async run() {
      await wallet('/faults', { delayMs: 1_000, loseAnswerRate: 0.3 });
      await sleep(4_000);
      for (let i = 0; i < 2; i++) {
        await Promise.all((await readyPods('worker')).map(crash));
        await until('Kubernetes notices', 30, async () => (await readyPods('worker')).length < 2);
        await until('two workers are ready', 60, async () => (await readyPods('worker')).length >= 2);
        await sleep(4_000);
      }
      const { repeats } = await wallet('/stats');
      await wallet('/faults', {});
      return [`The wallet was asked again for ${repeats - walletBefore.repeats} credits it had already paid.`];
    },
  },
  'database-restart': {
    title: 'Kill MySQL (kill -9)',
    async run() {
      const before = (await restarts('api')) + (await restarts('worker'));
      const start = Date.now();
      await crash('mysql-0');
      await until('MySQL is gone', 30, async () => (await readyPods('mysql')).length === 0);
      await until('MySQL is ready again', 120, async () => (await readyPods('mysql')).length === 1);
      const ms = Date.now() - start;
      const after = (await restarts('api')) + (await restarts('worker'));
      return [`MySQL was back after ${(ms / 1000).toFixed(0)} s. API and worker restarts: ${after - before}.`];
    },
  },
  'node-drain': {
    title: 'Empty a node for maintenance',
    async run() {
      // Not the node with the database. Its disk is on that node, so it can't move.
      const databaseNode = await nodeOf('mysql-0');
      const pods = [...(await readyPods('api')), ...(await readyPods('worker'))];
      const nodes = await Promise.all(pods.map(nodeOf));
      const node = nodes.find((name) => name !== databaseNode);
      if (!node) throw new Error('Every pod is on the database’s node');
      const moved = nodes.filter((name) => name === node).length;
      // The wallet stand-in keeps its records in memory, so it stays where it is.
      const selector = 'app.kubernetes.io/name in (api,worker)';
      await k(
        'drain',
        node,
        '--ignore-daemonsets',
        '--delete-emptydir-data',
        '--timeout=100s',
        `--pod-selector=${selector}`,
      );
      await rolledOut('api');
      await rolledOut('worker');
      await k('uncordon', node);
      return [`${moved} pods moved to other nodes.`];
    },
  },
  autoscale: {
    title: 'Thirty people reload the list without a pause for 90 seconds',
    async run() {
      await until('the autoscaler has CPU numbers', 120, async () => {
        const path = '{.status.currentMetrics[0].resource.current.averageUtilization}';
        return (await k('get', 'hpa', 'api', '-o', `jsonpath=${path}`)) !== '';
      });
      let most = 0;
      const count = async () => {
        most = Math.max(most, (await readyPods('api')).length);
      };
      const timer = setInterval(() => count().catch(() => {}), 2_000);
      await readHeavily(90);
      clearInterval(timer);
      if (most <= 2) throw new Error('The autoscaler added no pods');
      return [`Went from 2 to ${most} API pods.`];
    },
  },
};

const names = process.argv.slice(2);
const chosen = names.length > 0 ? names : Object.keys(drills);
let walletBefore = await wallet('/stats');
let bad = false;
const table: string[] = [];

for (const name of chosen) {
  const drill = drills[name];
  if (!drill) throw new Error(`No drill called ${name}. There are: ${Object.keys(drills).join(', ')}`);
  console.log(`\n${drill.title}`);
  await wallet('/faults', {});
  walletBefore = await wallet('/stats');
  const load = startLoad(await signIn('hana'));
  await sleep(3_000);
  const notes = await drill.run();
  await sleep(3_000);
  await load.stop();
  const backlogMs = await until('every credit is paid', 180, async () => {
    return (await sql('SELECT COUNT(*) FROM outbox WHERE next_attempt_at IS NOT NULL'))[0]?.[0] === '0';
  });

  const stored = new Map(
    (await sql("SELECT idempotency_key, id FROM credits WHERE customer_id = 'cus_drill'")).map(([key, id]) => [
      key,
      id,
    ]),
  );
  // Every payment the wallet made during this drill, in order. One that isn't for a new credit is money given twice.
  const paid = (await wallet('/stats')).paid.slice(walletBefore.paid.length);
  const paidIds = new Set(paid);
  const ids = [...load.credits.values()];
  const lost = [...load.credits].filter(([key, id]) => stored.get(key) !== id).length;
  const unpaid = ids.filter((id) => !paidIds.has(id)).length;
  const twice = paid.length - new Set(ids).size + unpaid;
  const unanswered = load.sent - load.credits.size;
  const failures = [...load.failed].map(([status, count]) => `${count} x ${status}`).join(', ') || 'none';
  const firstTry = [...load.failed.values()].reduce((a, b) => a + b, 0);

  if (lost + unpaid + twice + unanswered > 0) bad = true;
  // These three are supposed to be invisible to the people using the tool.
  if (['rollout', 'bad-release', 'node-drain'].includes(name) && firstTry > 0) bad = true;
  notes.push(`The last credit was paid ${(backlogMs / 1000).toFixed(0)} s after the load stopped.`);
  console.log(`  ${load.sent} requests. Failed on the first try: ${failures}. Slowest answer: ${load.slowestMs} ms.`);
  console.log(`  Lost: ${lost}. Not paid: ${unpaid}. Paid twice: ${twice}. Never answered: ${unanswered}.`);
  for (const note of notes) console.log(`  ${note}`);
  table.push(`| ${drill.title} | ${load.sent} | ${failures} | ${lost + unanswered} | ${twice} | ${notes.join(' ')} |`);
}

console.log(
  '\n| What was done | Requests | Failed on the first try | Lost | Paid twice | Notes |\n|---|---|---|---|---|---|',
);
console.log(table.join('\n'));
if (bad) {
  console.error('\nA drill broke a promise.');
  process.exit(1);
}
