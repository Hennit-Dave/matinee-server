import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import type { Logger } from '../http/logger.js';
import type { ShowtimeTopUp } from '../showtimes/topUp.js';

/**
 * When the showtime top-up runs (ADR 0022): a minute after each worker start, and every day at 03:00 UTC. Both are
 * jobs on the one existing queue (ADR 0008, 0019), so they get its retries, attempt logs and failed list.
 */
export const JOB_SHOWTIMES_TOP_UP = 'showtimes.top_up';
export const TOP_UP_SCHEDULE_ID = 'showtimes-top-up-daily';
export const TOP_UP_CRON = '0 3 * * *';

/**
 * - `priority`: BullMQ runs jobs without a priority first, so a waiting payment always goes ahead of a top-up.
 * - `attempts` / `backoff`: 1, 2, 4 and 8 minutes between tries, long enough to outlast a short TMDB outage.
 */
export const TOP_UP_JOB_OPTIONS = {
  priority: 10,
  attempts: 5,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: 100,
  removeOnFail: 1000,
} as const;

/** The worker handles one job at a time, so a stuck top-up must give the turn back to payments. */
export const TOP_UP_TIMEOUT_MS = 30_000;

/**
 * During a deploy the outgoing worker is still running for a moment. If it is a version from before the top-up existed
 * it would take the start job and discard it as an unknown kind, so the job waits until that worker is gone.
 */
export const TOP_UP_START_DELAY_MS = 60_000;

/** Registers the daily run and queues one for this start. Upserting by id means a restart never adds a second schedule. */
export async function scheduleTopUp(queue: Queue, startDelayMs = TOP_UP_START_DELAY_MS): Promise<void> {
  await queue.upsertJobScheduler(
    TOP_UP_SCHEDULE_ID,
    { pattern: TOP_UP_CRON, tz: 'UTC' },
    { name: JOB_SHOWTIMES_TOP_UP, data: { trigger: 'daily' }, opts: TOP_UP_JOB_OPTIONS },
  );
  await queue.add(
    JOB_SHOWTIMES_TOP_UP,
    { trigger: 'start' },
    { ...TOP_UP_JOB_OPTIONS, delay: startDelayMs, jobId: `showtimes-top-up-${randomUUID()}` },
  );
}

/**
 * Runs one top-up job. `topUp` is undefined when `TMDB_READ_TOKEN` is not set: the job then FAILS, through the same
 * log line and Sentry report as any other failed job, instead of quietly leaving the schedule to run dry. Payment
 * jobs do not depend on it either way.
 */
export async function handleTopUpJob(topUp: ShowtimeTopUp | undefined, timeoutMs = TOP_UP_TIMEOUT_MS): Promise<void> {
  if (!topUp) throw new Error('TMDB_READ_TOKEN is not set, so showtimes cannot be topped up.');

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Showtime top-up took longer than ${timeoutMs} ms.`)), timeoutMs);
  });
  try {
    await Promise.race([topUp.run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Schedules the top-up without holding up or stopping the worker: a failure here is logged and payments carry on. */
export function startTopUpSchedule(queue: Queue, logger: Logger): Promise<void> {
  return scheduleTopUp(queue).then(
    () => logger.info('showtime_top_up_scheduled', { note: `${TOP_UP_CRON} UTC` }),
    (err: unknown) => logger.error('showtime_top_up_schedule_failed', { reason: err instanceof Error ? err.message : String(err) }),
  );
}
