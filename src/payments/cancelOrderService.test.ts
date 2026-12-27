import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../http/errors.js';
import { createCancelOrderService } from './cancelOrderService.js';
import { createFakeOrderRepo, createFakePaymentGateway } from './fakes.js';

const SHOWTIME = '11111111-1111-4111-8111-111111111111';
const A1 = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const A2 = 'aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const ALICE = '0A11CE00-0000-4000-8000-000000000001';
const BOB = '0B0B0000-0000-4000-8000-000000000002';

function boot() {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const releasedCalls: string[][] = [];
  const service = createCancelOrderService({
    repo,
    gateway,
    bookings: {
      releaseHolds: async (req) => {
        releasedCalls.push([...req.seatIds]);
        return { released: [...req.seatIds] };
      },
    },
  });
  return { repo, gateway, service, releasedCalls };
}

async function seedOrder(
  repo: ReturnType<typeof createFakeOrderRepo>,
  gateway: ReturnType<typeof createFakePaymentGateway>,
  status: 'requires_payment' | 'succeeded' | 'failed' = 'requires_payment',
) {
  const pi = await gateway.createPaymentIntent({ amountCents: 2550, currency: 'gbp', metadata: {}, idempotencyKey: 'k' });
  const order = await repo.createOrder({
    reference: '22222222-2222-4222-8222-222222222222',
    ownerId: ALICE,
    showtimeId: SHOWTIME,
    seatIds: [A1, A2],
    seatTotalCents: 2400,
    feeCents: 150,
    totalCents: 2550,
    currency: 'gbp',
    stripePaymentIntentId: pi.id,
    idempotencyKey: 'k',
  });
  if (status !== 'requires_payment') await repo.setStatus(order.id, status);
  return { order, pi };
}

test('cancelling an unpaid order cancels Stripe FIRST, marks failed, then releases seats', async () => {
  const { repo, gateway, service, releasedCalls } = boot();
  const { order, pi } = await seedOrder(repo, gateway);

  const result = await service.cancel({ reference: order.reference, ownerId: ALICE });
  assert.deepEqual(result, { reference: order.reference, status: 'canceled', released: [A1, A2] });
  assert.deepEqual(gateway.cancelled, [pi.id]);
  assert.equal(repo.orders.get(order.id)?.status, 'failed');
  assert.deepEqual(releasedCalls, [[A1, A2]]);
});

test('if payment went through first, cancel refuses with 409 payment_in_progress and keeps order and seats', async () => {
  const { repo, gateway, service, releasedCalls } = boot();
  const { order, pi } = await seedOrder(repo, gateway);
  gateway.cancelFails.add(pi.id);
  gateway.intents.get(pi.id)!.status = 'succeeded';

  await assert.rejects(
    service.cancel({ reference: order.reference, ownerId: ALICE }),
    (err) => err instanceof ApiError && err.code === 'payment_in_progress',
  );
  assert.equal(repo.orders.get(order.id)?.status, 'requires_payment');
  assert.deepEqual(releasedCalls, [], 'seats must NOT be released when payment went through');
});

test('already succeeded order refuses cancellation with 409 payment_in_progress and releases nothing', async () => {
  const { repo, gateway, service, releasedCalls } = boot();
  const { order } = await seedOrder(repo, gateway, 'succeeded');

  await assert.rejects(
    service.cancel({ reference: order.reference, ownerId: ALICE }),
    (err) => err instanceof ApiError && err.code === 'payment_in_progress',
  );
  assert.deepEqual(gateway.cancelled, []);
  assert.deepEqual(releasedCalls, []);
});

test('Stripe unreachable returns 503 payment_unavailable and keeps order and seats intact', async () => {
  const { repo, gateway, service, releasedCalls } = boot();
  const { order } = await seedOrder(repo, gateway);
  gateway.down = true;

  await assert.rejects(
    service.cancel({ reference: order.reference, ownerId: ALICE }),
    (err) => err instanceof ApiError && err.code === 'payment_unavailable',
  );
  assert.equal(repo.orders.get(order.id)?.status, 'requires_payment');
  assert.deepEqual(releasedCalls, []);
});

test('stranger cannot cancel another user order (404)', async () => {
  const { repo, gateway, service, releasedCalls } = boot();
  const { order } = await seedOrder(repo, gateway);

  await assert.rejects(
    service.cancel({ reference: order.reference, ownerId: BOB }),
    (err) => err instanceof ApiError && err.code === 'not_found',
  );
  assert.deepEqual(gateway.cancelled, []);
  assert.deepEqual(releasedCalls, []);
});

test('cancelling an already-failed order still retries releasing seats if Redis was down the first time', async () => {
  const { repo, gateway, service, releasedCalls } = boot();
  const { order } = await seedOrder(repo, gateway, 'failed');

  const result = await service.cancel({ reference: order.reference, ownerId: ALICE });
  assert.deepEqual(result, { reference: order.reference, status: 'failed', released: [A1, A2] });
  assert.deepEqual(gateway.cancelled, [], 'already-failed order does not call Stripe cancel again');
  assert.deepEqual(releasedCalls, [[A1, A2]], 'retries Redis release for already-failed order');
});
