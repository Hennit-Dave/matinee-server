import type { Queue } from 'bullmq';
import type { Logger } from '../http/logger.js';

/**
 * Runs abandoned-order cleanup every 5 minutes on the existing payments queue (ADR 0008, 0019),
 * at low priority so real payments always go first.
 */
export const JOB_ABANDONED_ORDERS = 'orders.close_abandoned';
export const ABANDONED_ORDERS_SCHEDULE_ID = 'orders-close-abandoned';
export const ABANDONED_ORDERS_CRON = '*/5 * * * *';

export const ABANDONED_ORDERS_JOB_OPTIONS = {
  priority: 10,
  attempts: 3,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: 50,
  removeOnFail: 200,
} as const;

export async function scheduleAbandonedOrders(queue: Queue): Promise<void> {
  await queue.upsertJobScheduler(
    ABANDONED_ORDERS_SCHEDULE_ID,
    { pattern: ABANDONED_ORDERS_CRON, tz: 'UTC' },
    { name: JOB_ABANDONED_ORDERS, data: { trigger: 'schedule' }, opts: ABANDONED_ORDERS_JOB_OPTIONS },
  );
}

export function startAbandonedOrdersSchedule(queue: Queue, logger: Logger): Promise<void> {
  return scheduleAbandonedOrders(queue).then(
    () => logger.info('abandoned_orders_scheduled', { note: `${ABANDONED_ORDERS_CRON} UTC` }),
    (err: unknown) => logger.error('abandoned_orders_schedule_failed', { reason: err instanceof Error ? err.message : String(err) }),
  );
}
