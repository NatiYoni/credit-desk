export interface Payment {
  creditId: string;
  customerId: string;
  amountCents: number;
}

export type PayResult =
  | { kind: 'paid' }
  /** Worth another attempt: a timeout, a 5xx, a rate limit. The wallet may or may not have paid. */
  | { kind: 'retry'; error: string }
  /** The wallet understood and said no. Asking again gives the same answer. */
  | { kind: 'refused'; error: string };

export type Wallet = (payment: Payment) => Promise<PayResult>;

export function createWallet(options: { url: string; token: string; timeoutMs: number }): Wallet {
  const endpoint = new URL('/v1/credits', options.url);
  return async ({ creditId, customerId, amountCents }) => {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.token}`,
          // R6: the same credit always has the same key, so the wallet can recognise a repeat.
          'idempotency-key': creditId,
        },
        body: JSON.stringify({ customerId, amountCents }),
      });
      await response.body?.cancel();
      if (response.ok) return { kind: 'paid' };
      const error = `wallet answered ${response.status}`;
      const temporary = response.status >= 500 || [401, 403, 408, 409, 425, 429].includes(response.status);
      return temporary ? { kind: 'retry', error } : { kind: 'refused', error };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      return { kind: 'retry', error: timedOut ? 'wallet timed out' : 'wallet unreachable' };
    }
  };
}
