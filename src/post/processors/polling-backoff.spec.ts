import { cappedBackoff, POLLING_ATTEMPTS } from './polling-backoff';

const job = (delay: number) => ({ opts: { backoff: { type: 'capped', delay } } }) as any;

describe('cappedBackoff', () => {
  it('doubles the wait up to 10 minutes', () => {
    const waits = [1, 2, 6, 7, 8, 100].map((n) => cappedBackoff(n, 'capped', undefined, job(10000)) / 1000);
    expect(waits).toEqual([10, 20, 320, 600, 600, 600]);
  });

  it('covers about 22 hours', () => {
    let total = 0;
    for (let n = 1; n < POLLING_ATTEMPTS; n++) total += cappedBackoff(n, 'capped', undefined, job(10000));
    expect(total / 3_600_000).toBeGreaterThan(21);
    expect(total / 3_600_000).toBeLessThan(24);
  });
});
