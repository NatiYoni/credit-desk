import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backoff } from '../../src/deliver.ts';
import { createWallet } from '../../src/wallet.ts';
import { startWallet } from '../helpers.ts';

describe('R7: backoff', () => {
  it('doubles, stays within half and full, and stops at ten minutes', () => {
    expect(backoff(1, 1_000, 0)).toBe(500);
    expect(backoff(1, 1_000, 1)).toBe(1_000);
    expect(backoff(4, 1_000, 1)).toBe(8_000);
    expect(backoff(40, 1_000, 1)).toBe(600_000);
  });
});

describe('wallet client', () => {
  let fake: Awaited<ReturnType<typeof startWallet>>;
  beforeEach(async () => {
    fake = await startWallet();
  });
  afterEach(() => fake.close());

  const payment = { creditId: 'credit-1', customerId: 'cus_1', amountCents: 700 };
  const client = (token = 'wallet-token', url = fake.url) => createWallet({ url, token, timeoutMs: 100 });

  it('R6: sends the credit id as the key, so a repeat pays once', async () => {
    expect(await client()(payment)).toEqual({ kind: 'paid' });
    expect(await client()(payment)).toEqual({ kind: 'paid' });
    expect(fake.payments).toEqual([{ key: 'credit-1', customerId: 'cus_1', amountCents: 700 }]);
  });

  it.each([
    [500, 'retry'],
    [429, 'retry'],
    [409, 'retry'],
    [400, 'refused'],
    [422, 'refused'],
  ])('treats %i as %s', async (forceStatus, kind) => {
    fake.setFaults({ forceStatus });
    expect(await client()(payment)).toMatchObject({ kind, error: `wallet answered ${forceStatus}` });
  });

  it('retries after our own token is refused, because rotating it fixes that', async () => {
    expect(await client('old-token')(payment)).toMatchObject({ kind: 'retry' });
  });

  it('retries after a timeout and when nothing answers', async () => {
    fake.setFaults({ delayMs: 500 });
    expect(await client()(payment)).toEqual({ kind: 'retry', error: 'wallet timed out' });
    expect(await client('t', 'http://127.0.0.1:1')(payment)).toEqual({ kind: 'retry', error: 'wallet unreachable' });
  });
});
