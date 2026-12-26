// What the smoke test and the drills share: signing in, asking for credits, and looking inside the cluster.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const URL_BASE = process.env.CREDIT_DESK_URL ?? 'http://127.0.0.1:8080';
const CONTEXT = process.env.CONTEXT ?? 'kind-credit-desk';
const run = promisify(execFile);

/** kubectl in the credit-desk namespace. Always names the cluster, so it can't act on another one. */
export async function k(...args: string[]): Promise<string> {
  const { stdout } = await run('kubectl', ['--context', CONTEXT, '-n', 'credit-desk', ...args], { maxBuffer: 2 ** 26 });
  return stdout.trim();
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(what: string, seconds: number, check: () => Promise<boolean>): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < seconds * 1000) {
    if (await check().catch(() => false)) return Date.now() - start;
    await sleep(250);
  }
  throw new Error(`Waited ${seconds} s: ${what}`);
}

export async function signIn(user: string): Promise<string> {
  const response = await fetch(`${URL_BASE}/sign-in`, {
    method: 'POST',
    body: new URLSearchParams({ user }),
    redirect: 'manual',
  });
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error(`Sign-in for ${user} answered ${response.status}`);
  return cookie;
}

export async function call(cookie: string, method: string, path: string, body?: object, key?: string) {
  const response = await fetch(`${URL_BASE}/api${path}`, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: {
      cookie,
      ...(body && { 'content-type': 'application/json' }),
      ...(key && { 'idempotency-key': key }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  // biome-ignore lint/suspicious/noExplicitAny: the tests check what is in it.
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

/** The wallet's network policy lets only the worker in, so this asks from inside its own pod. */
export async function wallet(path: '/stats' | '/faults', body?: object): Promise<{ paid: string[]; repeats: number }> {
  const init = body ? `, { method: 'POST', body: ${JSON.stringify(JSON.stringify(body))} }` : '';
  const script = `fetch('http://localhost:9000${path}'${init}).then((r) => r.text()).then(console.log)`;
  return JSON.parse(await k('exec', 'deploy/wallet', '--', '/nodejs/bin/node', '-e', script));
}

export async function sql(query: string): Promise<string[][]> {
  const script = 'MYSQL_PWD=$(cat /secrets/password) mysql -uroot -N -B credit_desk -e "$0"';
  const out = await k('exec', 'mysql-0', '--', 'sh', '-c', script, query);
  return out ? out.split('\n').map((line) => line.split('\t')) : [];
}

export const readyPods = async (app: string): Promise<string[]> => {
  const path =
    '{range .items[?(@.status.phase=="Running")]}{.metadata.name}{" "}{.status.conditions[?(@.type=="Ready")].status}{" "}{.metadata.deletionTimestamp}{"\\n"}{end}';
  const out = await k('get', 'pods', '-l', `app.kubernetes.io/name=${app}`, '-o', `jsonpath=${path}`);
  return out.split('\n').flatMap((line) => {
    const [name, ready, deleting] = line.trim().split(' ');
    return name && ready === 'True' && !deleting ? [name] : [];
  });
};

/** kill -9 from the node, so the process gets no signal it could handle. Kubernetes only sees that it is gone. */
export async function crash(pod: string): Promise<void> {
  const path = '{.spec.nodeName} {.status.containerStatuses[0].containerID}';
  const [node, id] = (await k('get', 'pod', pod, '-o', `jsonpath=${path}`)).split(' ');
  const container = id?.replace('containerd://', '');
  if (!node || !container) throw new Error(`${pod} has no running container`);
  const script = 'kill -9 "$(crictl inspect -o go-template --template "{{.info.pid}}" "$0")"';
  await run('docker', ['exec', node, 'sh', '-c', script, container]);
}
