import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MySqlContainer } from '@testcontainers/mysql';
import type { TestProject } from 'vitest/node';

/** One real MySQL for the whole run. The locking is what's being tested, so it is never mocked. */
export default async function setup(project: TestProject) {
  const certs = mkdtempSync(join(tmpdir(), 'credit-desk-certs-'));
  execFileSync('scripts/dev-certs.sh', [certs]);
  const container = await new MySqlContainer('mysql:8.4')
    .withRootPassword('root-password-for-tests')
    .withCopyFilesToContainer(
      ['ca.pem', 'server.pem', 'server-key.pem'].map((file) => ({
        source: join(certs, file),
        target: `/certs/${file}`,
        mode: 0o644,
      })),
    )
    .withCommand([
      '--ssl-ca=/certs/ca.pem',
      '--ssl-cert=/certs/server.pem',
      '--ssl-key=/certs/server-key.pem',
      '--require-secure-transport=ON',
    ])
    .start();
  project.provide('mysql', { host: container.getHost(), port: container.getPort(), caFile: join(certs, 'ca.pem') });
  return async () => {
    await container.stop();
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    mysql: { host: string; port: number; caFile: string };
  }
}
