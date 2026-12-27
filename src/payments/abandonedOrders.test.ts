import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_ABANDON_AFTER_MS, closeAbandonedOrders } from './abandonedOrders.js';
import { createFakeOrderRepo, createFakePaymentGateway } from './fakes.js';

const SHOWTIME = '11111111-1111-4111-8111-111111111111';
const A1 = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const OWNER = '0A11CE00-0000-4000-8000-000000000001';

async function seedOrder(
  repo: ReturnType<typeof createFakeOrderRepo>,
  gateway: ReturnType<typeof createFakePaymentGateway>,
  createdAt: Date,
  idempotencyKey: string,
) {
  const pi = await gateway.createPaymentIntent({ amountCents: 2000, currency: 'gbp', metadata: {}, idempotencyKey });
  const order = await repo.createOrder({
    reference: `33333333-3333-4333-8333-00000000000${repo.orders.size + 1}`,
    ownerId: OWNER,
    showtimeId: SHOWTIME,
    seatIds: [A1],
    seatTotalCents: 1850,
    feeCents: 150,
    totalCents: 2000,
    currency: 'gbp',
    stripePaymentIntentId: pi.id,
    idempotencyKey,
  });
  order.createdAt = createdAt;
  return { order, pi };
}

test('closes old requires_payment orders whose hold has ended', async () => {
  const now = Date.now();
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const { order, pi } = await seedOrder(repo, gateway, new Date(now - ORDER_ABANDON_AFTER_MS - 1_000), 'old');

  const summary = await closeAbandonedOrders({
    repo,
    gateway,
    holds: { heldBy: async () => [] },
    now: () => now,
  });

  assert.deepEqual(summary, { checked: 1, closed: 1, skippedHeld: 0, skippedUnclosed: 0 });
  assert.deepEqual(gateway.cancelled, [pi.id]);
  assert.equal(repo.orders.get(order.id)?.status, 'failed');
});

test('leaves orders alone while the owner still holds the seats', async () => {
  const now = Date.now();
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const { order } = await seedOrder(repo, gateway, new Date(now - ORDER_ABANDON_AFTER_MS - 1_000), 'still-held');

  const summary = await closeAbandonedOrders({
    repo,
    gateway,
    holds: { heldBy: async () => [A1] },
    now: () => now,
  });

  assert.deepEqual(summary, { checked: 1, closed: 0, skippedHeld: 1, skippedUnclosed: 0 });
  assert.deepEqual(gateway.cancelled, []);
  assert.equal(repo.orders.get(order.id)?.status, 'requires_payment');
});

test('never closes an order if Stripe refuses to cancel (payment went through)', async () => {
  const now = Date.now();
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const { order, pi } = await seedOrder(repo, gateway, new Date(now - ORDER_ABANDON_AFTER_MS - 1_000), 'paid-race');
  gateway.cancelFails.add(pi.id);

  const summary = await closeAbandonedOrders({
    repo,
    gateway,
    holds: { heldBy: async () => [] },
    now: () => now,
  });

  assert.deepEqual(summary, { checked: 1, closed: 0, skippedHeld: 0, skippedUnclosed: 1 });
  assert.equal(repo.orders.get(order.id)?.status, 'requires_payment');
});
