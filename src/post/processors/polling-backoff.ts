import { Job } from 'bullmq';

const MAX_DELAY_MS = 10 * 60 * 1000;

/** The name of the wait rule in the job options. AsyncPollingProcessor holds the rule. */
export const CAPPED_BACKOFF = 'capped';

/** With the 10-minute limit, 140 checks cover about 22 hours. */
export const POLLING_ATTEMPTS = 140;

/**
 * Doubles the wait after each check, up to 10 minutes. Without the limit, the
 * tenth check of a TikTok post waits 43 minutes and the sixteenth 45 hours.
 */
export function cappedBackoff(attemptsMade: number, _type?: string, _error?: Error, job?: Pick<Job, 'opts'>): number {
  const backoff = job?.opts?.backoff;
  const base = (typeof backoff === 'object' && backoff.delay) || 5000;
  return Math.min(base * 2 ** (attemptsMade - 1), MAX_DELAY_MS);
}
