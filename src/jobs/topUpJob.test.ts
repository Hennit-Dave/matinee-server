import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleTopUpJob } from './topUpJob.js';

test('without a TMDB token the job fails and says which variable is missing', async () => {
  await assert.rejects(handleTopUpJob(undefined), /TMDB_READ_TOKEN is not set/);
});

test('the job runs the top-up once, and a failure inside it fails the job so BullMQ retries', async () => {
  let runs = 0;
  await handleTopUpJob({ run: async () => { runs += 1; return { added: 3 }; } });
  assert.equal(runs, 1);
  await assert.rejects(handleTopUpJob({ run: async () => { throw new Error('movie source failed: timeout'); } }), /movie source failed/);
});

test('a top-up that hangs is given up on, so it cannot hold the worker from payment jobs', async () => {
  await assert.rejects(handleTopUpJob({ run: () => new Promise(() => {}) }, 20), /took longer than 20 ms/);
});
