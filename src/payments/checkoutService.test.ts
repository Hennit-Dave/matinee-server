import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../http/errors.js';
import { createCheckoutService, type CheckoutService } from './checkoutService.js';
import { SERVICE_FEE_CENTS } from './config.js';
import { createFakeOrderRepo, createFakePaymentGateway, type FakePaymentGateway } from './fakes.js';

const SHOWTIME = '11111111-1111-4111-8111-111111111111';
const A1 = 'aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const A2 = 'aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const OWNER = '0A11CE00-0000-4000-8000-000000000001';

function boot(priceCents = 1850, gateway?: FakePaymentGateway) {
  const repo = createFakeOrderRepo();
  const gw = gateway ?? createFakePaymentGateway();
  const verifyCalls: string[][] = [];
  const service = createCheckoutService({
    repo,
    gateway: gw,
    bookings: {
      verifyHolds: async (req) => {
        verifyCalls.push([...req.seatIds]);
        return { showtimeId: req.showtimeId, priceCents, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) };
      },
    },
  });
  return { service, repo, gateway: gw, verifyCalls };
}

const checkout = (service: CheckoutService, seatIds: string[], idempotencyKey = 'key-1') =>
  service.checkout({ showtimeId: SHOWTIME, ownerId: OWNER, seatIds, idempotencyKey });

test('checkout prices the order server-side (seats + one flat fee) and returns a client_secret', async () => {
  const { service, repo, gateway, verifyCalls } = boot(1850);
  const result = await checkout(service, [A1, A2]);
  assert.equal(result.created, true);
  assert.equal(result.seatTotalCents, 3700);
  assert.equal(result.feeCents, SERVICE_FEE_CENTS);
  assert.equal(result.totalCents, 3850);
  assert.equal(result.totalFormatted, '£38.50');
  assert.equal(result.currency, 'gbp');
  assert.match(result.clientSecret ?? '', /_secret$/);
  assert.equal(gateway.intents.size, 1);
  assert.equal([...gateway.intents.values()][0]!.amountCents, 3850);
  assert.deepEqual(verifyCalls, [
    [A1, A2],
    [A1, A2],
  ], 'verified before createPaymentIntent and re-verified after order insert');
  assert.equal(repo.orders.size, 1);
  const order = [...repo.orders.values()][0]!;
  assert.equal(order.reference, result.reference);
  assert.equal(order.status, 'requires_payment');
  assert.deepEqual(order.seatIds, [A1, A2]);
});

test('an idempotent replay returns the SAME order and PaymentIntent (no second charge)', async () => {
  const { service, gateway, verifyCalls } = boot(1850);
  const first = await checkout(service, [A1]);
  const second = await checkout(service, [A1]);
  assert.equal(second.created, false);
  assert.equal(second.reference, first.reference);
  assert.equal(second.clientSecret, first.clientSecret);
  assert.equal(gateway.intents.size, 1, 'no second PaymentIntent was created');
  assert.equal(verifyCalls.length, 3, 'verified before and after create on first call, plus before replaying an unpaid order');
});

test('an idempotency key reused with DIFFERENT seats is a 409, never a silent wrong answer', async () => {
  const { service } = boot(1850);
  await checkout(service, [A1], 'key-1');
  await assert.rejects(checkout(service, [A2], 'key-1'), (err) => err instanceof ApiError && err.code === 'idempotency_mismatch');
});

test('a caller who no longer holds the seats is refused before any PaymentIntent is made', async () => {
  const gateway = createFakePaymentGateway();
  const strict = createCheckoutService({
    repo: createFakeOrderRepo(),
    gateway,
    bookings: { verifyHolds: async () => Promise.reject(new ApiError('seat_not_held', { seatIds: [A1] })) },
  });
  await assert.rejects(strict.checkout({ showtimeId: SHOWTIME, ownerId: OWNER, seatIds: [A1], idempotencyKey: 'k' }), (err) => err instanceof ApiError && err.code === 'seat_not_held');
  assert.equal(gateway.intents.size, 0);
});

test('Stripe being down is a retryable 503 payment_unavailable, not a 500', async () => {
  const gateway = createFakePaymentGateway();
  gateway.down = true;
  const { service } = boot(1850, gateway);
  await assert.rejects(checkout(service, [A1]), (err) => err instanceof ApiError && err.code === 'payment_unavailable');
});

test('checkout returns formatted subtotal and fee alongside formatted total', async () => {
  const { service } = boot(1200);
  const result = await checkout(service, [A1, A2]);
  assert.equal(result.seatTotalFormatted, '£24.00');
  assert.equal(result.feeFormatted, '£1.50');
  assert.equal(result.totalFormatted, '£25.50');
});

test('expectedTotalCents mismatch creates nothing and returns 409 price_changed with fresh pricing', async () => {
  const { service, repo, gateway } = boot(1500);
  const err = await service
    .checkout({
      showtimeId: SHOWTIME,
      ownerId: OWNER,
      seatIds: [A1, A2],
      idempotencyKey: 'key-price',
      expectedTotalCents: 2550,
    })
    .catch((e: unknown) => e);
  assert.ok(err instanceof ApiError, `expected ApiError, got ${String(err)}`);
  assert.equal(err.code, 'price_changed');
  assert.deepEqual(err.pricing, {
    seatTotalCents: 3000,
    seatTotalFormatted: '£30.00',
    feeCents: 150,
    feeFormatted: '£1.50',
    totalCents: 3150,
    totalFormatted: '£31.50',
  });
  assert.equal(repo.orders.size, 0, 'no order created on price change');
  assert.equal(gateway.intents.size, 0, 'no PaymentIntent created on price change');
});

test('same owner, showing and seats during an open order returns that SAME order even with a new idempotency key (app restart)', async () => {
  const { service, repo, gateway } = boot(1200);
  const first = await checkout(service, [A1, A2], 'key-before-restart');
  const second = await checkout(service, [A2, A1], 'key-after-restart');
  assert.equal(second.created, false);
  assert.equal(second.reference, first.reference);
  assert.equal(second.clientSecret, first.clientSecret);
  assert.equal(repo.orders.size, 1);
  assert.equal(gateway.intents.size, 1);
});

test('same seats after a cancelled order gets a fresh order and PaymentIntent even with the same idempotency key', async () => {
  const { service, repo, gateway } = boot(1200);
  const first = await checkout(service, [A1, A2], 'same-deterministic-key');
  const firstOrder = [...repo.orders.values()][0]!;
  await repo.setStatus(firstOrder.id, 'failed');

  const second = await checkout(service, [A1, A2], 'same-deterministic-key');
  assert.equal(second.created, true);
  assert.notEqual(second.reference, first.reference);
  assert.notEqual(second.clientSecret, first.clientSecret);
  assert.equal(repo.orders.size, 2);
  assert.equal(gateway.intents.size, 2);
});

test('crossing release during createPaymentIntent cancels the PaymentIntent and marks the order failed', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  let verifyCount = 0;
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => {
        verifyCount += 1;
        if (verifyCount === 2) throw new ApiError('seat_not_held', { seatIds: [...req.seatIds] });
        return { showtimeId: req.showtimeId, priceCents: 1200, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) };
      },
    },
  });

  await assert.rejects(checkout(service, [A1, A2], 'key-race'), (err) => err instanceof ApiError && err.code === 'seat_not_held');
  const order = [...repo.orders.values()][0]!;
  assert.equal(gateway.cancelled.length, 1, 'PaymentIntent must be cancelled when hold vanished mid-checkout');
  assert.equal(order.status, 'failed', 'no payable order survives without a hold');
});

test('crossing release where Stripe already succeeded keeps the order open so the webhook settles or refunds it', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const origCreate = gateway.createPaymentIntent.bind(gateway);
  gateway.createPaymentIntent = async (params) => {
    const pi = await origCreate(params);
    gateway.cancelFails.add(pi.id);
    return pi;
  };
  let verifyCount = 0;
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => {
        verifyCount += 1;
        if (verifyCount === 2) throw new ApiError('seat_not_held', { seatIds: [...req.seatIds] });
        return { showtimeId: req.showtimeId, priceCents: 1200, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) };
      },
    },
  });

  const result = await checkout(service, [A1, A2], 'key-race-paid');
  const order = [...repo.orders.values()][0]!;
  assert.equal(order.reference, result.reference);
  assert.equal(order.status, 'requires_payment', 'never close an order whose PaymentIntent could not be cancelled');
});

test('replaying an open order whose hold has ended cancels the PaymentIntent, closes the order, and returns 409 seat_not_held', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  let held = true;
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => {
        if (!held) throw new ApiError('seat_not_held', { seatIds: [...req.seatIds] });
        return { showtimeId: req.showtimeId, priceCents: 1200, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) };
      },
    },
  });

  const first = await checkout(service, [A1, A2], 'key-expire-open');
  held = false;

  await assert.rejects(
    checkout(service, [A1, A2], 'new-key-after-restart'),
    (err) => err instanceof ApiError && err.code === 'seat_not_held',
  );
  const order = await repo.findByReference(first.reference);
  assert.equal(order?.status, 'failed');
  assert.equal(gateway.cancelled.length, 1);
});

test('replaying a same-key open order whose hold has ended cancels the PI, closes the order, and returns 409 seat_not_held', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  let held = true;
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => {
        if (!held) throw new ApiError('seat_not_held', { seatIds: [...req.seatIds] });
        return { showtimeId: req.showtimeId, priceCents: 1200, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) };
      },
    },
  });

  const first = await checkout(service, [A1, A2], 'same-key-expire');
  held = false;

  await assert.rejects(
    checkout(service, [A1, A2], 'same-key-expire'),
    (err) => err instanceof ApiError && err.code === 'seat_not_held',
  );
  const order = await repo.findByReference(first.reference);
  assert.equal(order?.status, 'failed');
  assert.equal(gateway.cancelled.length, 1);
});

test('replaying an open order whose hold ended after Stripe already paid keeps the order open', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  let held = true;
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => {
        if (!held) throw new ApiError('seat_not_held', { seatIds: [...req.seatIds] });
        return { showtimeId: req.showtimeId, priceCents: 1200, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) };
      },
    },
  });

  const first = await checkout(service, [A1, A2], 'key-paid-expired');
  const piId = (await repo.findByReference(first.reference))!.stripePaymentIntentId;
  gateway.cancelFails.add(piId);
  gateway.intents.get(piId)!.status = 'succeeded';
  held = false;

  const replayed = await checkout(service, [A1, A2], 'key-paid-expired');
  assert.equal(replayed.reference, first.reference);
  assert.equal((await repo.findByReference(first.reference))!.status, 'requires_payment');
});

test('same seats after a refunded order gets a fresh order and PaymentIntent even with the same idempotency key', async () => {
  const { service, repo, gateway } = boot(1200);
  const first = await checkout(service, [A1, A2], 'same-key-after-refund');
  const firstOrder = [...repo.orders.values()][0]!;
  await repo.setStatus(firstOrder.id, 'refunded');

  const second = await checkout(service, [A1, A2], 'same-key-after-refund');
  assert.equal(second.created, true);
  assert.notEqual(second.reference, first.reference);
  assert.notEqual(second.clientSecret, first.clientSecret);
  assert.equal(repo.orders.size, 2);
  assert.equal(gateway.intents.size, 2);
});

test('retrying createPaymentIntent after order save failure sends the exact same metadata.reference', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const seenMetadataRefs: string[] = [];
  const origCreate = gateway.createPaymentIntent.bind(gateway);
  gateway.createPaymentIntent = async (params) => {
    seenMetadataRefs.push(params.metadata.reference ?? '');
    return origCreate(params);
  };
  let failOnce = true;
  const origSave = repo.createOrder.bind(repo);
  repo.createOrder = async (input) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('transient db write failure');
    }
    return origSave(input);
  };
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => ({ showtimeId: req.showtimeId, priceCents: 1200, seats: req.seatIds.map((id, i) => ({ id, row: 'A', number: i + 1 })) }),
    },
  });

  await assert.rejects(checkout(service, [A1, A2], 'stable-ref-key'), /transient db write failure/);
  const second = await checkout(service, [A1, A2], 'stable-ref-key');

  assert.equal(seenMetadataRefs.length, 2);
  assert.equal(seenMetadataRefs[0], seenMetadataRefs[1], 'retry must reuse the same deterministic reference metadata');
  assert.equal(second.reference, seenMetadataRefs[0]);
});

test('preview verifies holds and returns formatted subtotal, fee, total and remaining ms without creating an order or PaymentIntent', async () => {
  const repo = createFakeOrderRepo();
  const gateway = createFakePaymentGateway();
  const service = createCheckoutService({
    repo,
    gateway,
    bookings: {
      verifyHolds: async (req) => ({
        showtimeId: req.showtimeId,
        priceCents: 1200,
        seats: [
          { id: A2, row: 'C', number: 2 },
          { id: A1, row: 'C', number: 1 },
        ],
      }),
    },
    holds: {
      expiresInMsFor: async () => 540_000,
    },
  });

  const preview = await service.preview({ showtimeId: SHOWTIME, ownerId: OWNER, seatIds: [A2, A1] });
  assert.deepEqual(preview, {
    showtimeId: SHOWTIME,
    seats: [
      { seatId: A1, row: 'C', number: 1 },
      { seatId: A2, row: 'C', number: 2 },
    ],
    seatTotalCents: 2400,
    seatTotalFormatted: '£24.00',
    feeCents: 150,
    feeFormatted: '£1.50',
    totalCents: 2550,
    totalFormatted: '£25.50',
    currency: 'gbp',
    expiresInMs: 540_000,
  });
  assert.equal(repo.orders.size, 0, 'preview must not create an order');
  assert.equal(gateway.intents.size, 0, 'preview must not create a PaymentIntent');
});
