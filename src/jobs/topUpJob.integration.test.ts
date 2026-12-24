import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Queue, Worker, type Job } from 'bullmq';
import { assertLoopbackRedis } from '../bookings/testkit.js';
import { createLogger } from '../http/logger.js';
import { createBullMqConnection } from './connection.js';
import { JOB_PAYMENT_SUCCEEDED } from './queue.js';
import { JOB_SHOWTIMES_TOP_UP, TOP_UP_CRON, TOP_UP_JOB_OPTIONS, TOP_UP_SCHEDULE_ID, TOP_UP_START_DELAY_MS, handleTopUpJob, scheduleTopUp } from './topUpJob.js';

/** Real BullMQ on a throwaway LOCAL Redis, on a queue name of its own that is wiped afterwards. */
const allowed = process.env.TEST_DATABASE_ALLOWED === 'true';
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
const skip = !allowed || !TEST_REDIS_URL ? 'set TEST_DATABASE_ALLOWED=true, TEST_REDIS_URL to run' : false;

async function withQueue(run: (queue: Queue, connection: ReturnType<typeof createBullMqConnection>) => Promise<void>) {
  assertLoopbackRedis(TEST_REDIS_URL!);
  const connection = createBullMqConnection(createLogger(() => {}), TEST_REDIS_URL);
  const queue = new Queue(`itest-top-up-${randomUUID()}`, { connection });
  try {
    await run(queue, connection);
  } finally {
    await queue.obliterate({ force: true });
    await queue.close();
    connection.disconnect();
  }
}

test('each start queues one delayed run, and restarts share a single daily schedule', { skip }, async () => {
  await withQueue(async (queue) => {
    await scheduleTopUp(queue);
    await scheduleTopUp(queue);

    const schedulers = await queue.getJobSchedulers();
    assert.equal(schedulers.length, 1, 'a restart does not add a second schedule');
    assert.equal(schedulers[0]!.key, TOP_UP_SCHEDULE_ID);
    assert.equal(schedulers[0]!.pattern, TOP_UP_CRON);

    const delayed = await queue.getDelayed();
    const starts = delayed.filter((job) => job.data.trigger === 'start');
    const daily = delayed.filter((job) => job.data.trigger === 'daily');
    assert.equal(starts.length, 2, 'one run per start');
    assert.ok(starts.every((job) => job.opts.delay === TOP_UP_START_DELAY_MS));
    assert.equal(daily.length, 1, 'the next daily run is waiting');
    assert.equal(new Date(schedulers[0]!.next!).toISOString().slice(11, 16), '03:00');
    assert.equal(daily[0]!.opts.attempts, TOP_UP_JOB_OPTIONS.attempts);
  });
});

test('a payment goes ahead of a waiting top-up, and a failing top-up does not stop payments', { skip }, async () => {
  await withQueue(async (queue, connection) => {
    // The top-up was queued FIRST, then a payment; one more payment follows the failure.
    await queue.add(JOB_SHOWTIMES_TOP_UP, { trigger: 'start' }, { ...TOP_UP_JOB_OPTIONS, attempts: 1 });
    await queue.add(JOB_PAYMENT_SUCCEEDED, { eventId: 'evt_1' });

    const order: string[] = [];
    let failure: string | undefined;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const worker = new Worker(
      queue.name,
      async (job: Job) => {
        order.push(job.name === JOB_SHOWTIMES_TOP_UP ? 'top-up' : String(job.data.eventId));
        if (job.name === JOB_SHOWTIMES_TOP_UP) await handleTopUpJob(undefined);
      },
      { connection },
    );
    worker.on('failed', (_job, err) => {
      failure = err.message;
      void queue.add(JOB_PAYMENT_SUCCEEDED, { eventId: 'evt_2' });
    });
    worker.on('completed', (job) => { if (job.data.eventId === 'evt_2') finish(); });

    try {
      await finished;
      assert.deepEqual(order, ['evt_1', 'top-up', 'evt_2']);
      assert.match(failure ?? '', /TMDB_READ_TOKEN is not set/);
    } finally {
      await worker.close();
    }
  });
});
