import { createHash } from 'node:crypto';
import type { BookingService } from '../bookings/bookingService.js';
import type { HoldStore } from '../bookings/holdStore.js';
import { ApiError } from '../http/errors.js';
import type { Logger } from '../http/logger.js';
import { formatPriceCents } from '../showtimes/showtime.js';
import { CURRENCY, SERVICE_FEE_CENTS } from './config.js';
import { IdempotencyKeyConflictError, type OrderRecord, type OrderRepo } from './orderRepo.js';
import type { CheckoutPreviewResponse, CheckoutResponse } from './payments.js';
import type { PaymentGateway } from './stripe.js';

/**
 * Checkout preview and initiation (ADR 0019):
 * - `preview`: verifies the caller holds every seat and returns the server-computed, formatted breakdown and
 *   remaining hold time without creating any order or Stripe PaymentIntent.
 * - `checkout`: reuses any open `requires_payment` order for the same (owner, showtime, seats) even across an
 *   app restart — after re-checking that the hold is still live; derives a fresh key if a previous order with
 *   the same deterministic key was cancelled (`failed`) or refunded (`refunded`); derives a deterministic
 *   `reference` so a retry after a DB save failure sends identical metadata to Stripe; checks `expectedTotalCents`
 *   before creating anything; and re-verifies the Redis hold right after inserting the order.
 *
 * Residual crossing-request window: if `DELETE /holds` reads "no open order" just before `createOrder` commits
 * and then deletes Redis after checkout's post-insert `verifyHolds`, the order remains payable and ends in an
 * automatic refund via `handlePaymentSucceeded` if paid after release (never a paid booking with no seat and
 * no refund).
 */

export interface PreviewInput {
  showtimeId: string;
  ownerId: string;
  seatIds: readonly string[];
  requestId?: string;
}

export interface CheckoutInput {
  showtimeId: string;
  ownerId: string;
  seatIds: readonly string[];
  idempotencyKey: string;
  expectedTotalCents?: number;
  requestId?: string;
}

export interface CheckoutResult extends CheckoutResponse {
  /** false on an idempotent or open-order replay (the same order, returned again). */
  created: boolean;
}

export interface CheckoutService {
  preview(input: PreviewInput): Promise<CheckoutPreviewResponse>;
  checkout(input: CheckoutInput): Promise<CheckoutResult>;
}

export interface CheckoutServiceDeps {
  repo: OrderRepo;
  gateway: PaymentGateway;
  bookings: Pick<BookingService, 'verifyHolds'>;
  holds?: Pick<HoldStore, 'expiresInMsFor'>;
  logger?: Logger;
}

const sameSeats = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');

const pricingFor = (seatTotalCents: number, feeCents: number) => {
  const totalCents = seatTotalCents + feeCents;
  return {
    seatTotalCents,
    seatTotalFormatted: formatPriceCents(seatTotalCents),
    feeCents,
    feeFormatted: formatPriceCents(feeCents),
    totalCents,
    totalFormatted: formatPriceCents(totalCents),
  };
};

/**
 * Deterministic RFC 4122 UUID derived from `(ownerId, effectiveKey)`, so retrying `createPaymentIntent`
 * with the same Stripe idempotency key after a transient order-save failure sends the exact same metadata.
 */
function deterministicReference(ownerId: string, effectiveKey: string): string {
  const digest = createHash('sha256').update(`${ownerId}:${effectiveKey}`).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isHoldLostError(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.code === 'seat_not_held' || err.code === 'seat_taken' || err.code === 'showtime_cancelled');
}

export function createCheckoutService(deps: CheckoutServiceDeps): CheckoutService {
  const { repo, gateway, bookings, holds, logger } = deps;

  function toResponse(order: OrderRecord, clientSecret: string | null): CheckoutResponse {
    const pricing = pricingFor(order.seatTotalCents, order.feeCents);
    return {
      reference: order.reference,
      showtimeId: order.showtimeId,
      seatIds: order.seatIds,
      seatTotalCents: pricing.seatTotalCents,
      seatTotalFormatted: pricing.seatTotalFormatted,
      feeCents: pricing.feeCents,
      feeFormatted: pricing.feeFormatted,
      totalCents: order.totalCents,
      totalFormatted: formatPriceCents(order.totalCents),
      currency: order.currency,
      clientSecret,
      status: order.status,
    };
  }

  /** Any Stripe call that fails is "payment is down right now", not a 500. */
  function asUnavailable(err: unknown): never {
    throw new ApiError('payment_unavailable', { reason: err instanceof Error ? err.message : String(err) });
  }

  function assertExpectedTotal(expectedTotalCents: number | undefined, pricing: ReturnType<typeof pricingFor>): void {
    if (expectedTotalCents !== undefined && expectedTotalCents !== pricing.totalCents) {
      throw new ApiError('price_changed', { pricing });
    }
  }

  async function replay(order: OrderRecord): Promise<CheckoutResult> {
    let clientSecret: string | null;
    try {
      clientSecret = (await gateway.retrievePaymentIntent(order.stripePaymentIntentId)).clientSecret;
    } catch (err) {
      return asUnavailable(err);
    }
    return { created: false, ...toResponse(order, clientSecret) };
  }

  /**
   * Attempts to cancel a PaymentIntent when the hold is gone. Returns `true` if cancelled (or already canceled
   * in Stripe) and marks the order `failed`; returns `false` if Stripe reports the payment already succeeded or
   * is moving, leaving the order open for the webhook processor.
   */
  async function cancelIfUnpaid(order: OrderRecord, logEvent: string): Promise<boolean> {
    try {
      await gateway.cancelPaymentIntent(order.stripePaymentIntentId);
    } catch (cancelErr) {
      try {
        const intent = await gateway.retrievePaymentIntent(order.stripePaymentIntentId);
        if (intent.status !== 'canceled') {
          logger?.warn('checkout_abort_cancel_failed', {
            reference: order.reference,
            userId: order.ownerId,
            showtimeId: order.showtimeId,
            paymentIntentId: order.stripePaymentIntentId,
            note: `stripe_status=${intent.status}`,
            reason: cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
          });
          return false;
        }
      } catch (retrieveErr) {
        logger?.warn('checkout_abort_cancel_failed', {
          reference: order.reference,
          userId: order.ownerId,
          showtimeId: order.showtimeId,
          paymentIntentId: order.stripePaymentIntentId,
          reason: retrieveErr instanceof Error ? retrieveErr.message : String(retrieveErr),
        });
        return false;
      }
    }
    await repo.setStatus(order.id, 'failed');
    logger?.info(logEvent, {
      reference: order.reference,
      userId: order.ownerId,
      showtimeId: order.showtimeId,
      paymentIntentId: order.stripePaymentIntentId,
    });
    return true;
  }

  /** Verifies the hold before replaying an unpaid `requires_payment` order. */
  async function replayWithHoldCheck(
    order: OrderRecord,
    expectedTotalCents: number | undefined,
    requestId?: string,
  ): Promise<CheckoutResult> {
    if (order.status === 'requires_payment') {
      try {
        await bookings.verifyHolds({
          showtimeId: order.showtimeId,
          ownerId: order.ownerId,
          seatIds: order.seatIds,
          requestId,
        });
      } catch (err) {
        if (!isHoldLostError(err)) throw err;
        const cancelled = await cancelIfUnpaid(order, 'checkout_replay_aborted_hold_lost');
        if (cancelled) throw err;
        // Payment already moved/succeeded in Stripe: return the existing open order so the webhook settles/refunds.
        return replay(order);
      }
    }
    assertExpectedTotal(expectedTotalCents, pricingFor(order.seatTotalCents, order.feeCents));
    logger?.info('checkout_replayed', {
      reference: order.reference,
      userId: order.ownerId,
      showtimeId: order.showtimeId,
      seatCount: order.seatIds.length,
    });
    return replay(order);
  }

  /**
   * Finds an unused idempotency key when an earlier order with the deterministic base key was cancelled (`failed`)
   * or refunded (`refunded`), so the same seats can get a fresh PaymentIntent after an app restart.
   */
  async function resolveFreshIdempotencyKey(ownerId: string, baseKey: string): Promise<string> {
    let attempt = 1;
    for (;;) {
      const candidate = `${baseKey}:r${attempt}`;
      const taken = await repo.findByOwnerIdempotencyKey(ownerId, candidate);
      if (!taken) return candidate;
      attempt += 1;
    }
  }

  return {
    async preview(input) {
      const found = await bookings.verifyHolds({
        showtimeId: input.showtimeId,
        ownerId: input.ownerId,
        seatIds: input.seatIds,
        requestId: input.requestId,
      });

      const expiresInMs = holds?.expiresInMsFor
        ? await holds.expiresInMsFor(input.showtimeId, input.ownerId, input.seatIds)
        : 0;
      if (expiresInMs === null) {
        throw new ApiError('seat_not_held', { seatIds: [...input.seatIds] });
      }

      const seats = [...found.seats]
        .sort((a, b) => (a.row === b.row ? a.number - b.number : a.row < b.row ? -1 : 1))
        .map((seat) => ({ seatId: seat.id, row: seat.row, number: seat.number }));
      const pricing = pricingFor(found.priceCents * seats.length, SERVICE_FEE_CENTS);
      return {
        showtimeId: input.showtimeId,
        seats,
        ...pricing,
        currency: CURRENCY,
        expiresInMs,
      };
    },

    async checkout(input) {
      // 1. Open-order replay first: same owner, showing and seats returns the SAME open order even if the app
      //    restarted and sent a different Idempotency-Key — only if the hold is still live.
      const openOrder = await repo.findOpenOrderForSeats(input.ownerId, input.showtimeId, input.seatIds);
      if (openOrder) {
        return replayWithHoldCheck(openOrder, input.expectedTotalCents, input.requestId);
      }

      // 2. Idempotency-key replay. Cancelled (`failed`) and refunded (`refunded`) orders with the same base key
      //    are skipped so the same seats get a fresh payment even after an app restart.
      let effectiveKey = input.idempotencyKey;
      const existing = await repo.findByOwnerIdempotencyKey(input.ownerId, input.idempotencyKey);
      if (existing) {
        if (!sameSeats(existing.seatIds, input.seatIds)) throw new ApiError('idempotency_mismatch');
        if (existing.status !== 'failed' && existing.status !== 'refunded') {
          return replayWithHoldCheck(existing, input.expectedTotalCents, input.requestId);
        }
        effectiveKey = await resolveFreshIdempotencyKey(input.ownerId, input.idempotencyKey);
      }

      // 3. The "you may pay" gate: the caller must still hold every seat.
      const found = await bookings.verifyHolds({
        showtimeId: input.showtimeId,
        ownerId: input.ownerId,
        seatIds: input.seatIds,
        requestId: input.requestId,
      });

      const pricing = pricingFor(found.priceCents * input.seatIds.length, SERVICE_FEE_CENTS);
      assertExpectedTotal(input.expectedTotalCents, pricing);

      const reference = deterministicReference(input.ownerId, effectiveKey);
      let pi;
      try {
        pi = await gateway.createPaymentIntent({
          amountCents: pricing.totalCents,
          currency: CURRENCY,
          metadata: { reference, showtimeId: input.showtimeId, seatIds: JSON.stringify(input.seatIds), ownerId: input.ownerId },
          idempotencyKey: `${input.ownerId}:${effectiveKey}`,
        });
      } catch (err) {
        return asUnavailable(err);
      }

      let order: OrderRecord;
      try {
        order = await repo.createOrder({
          reference,
          ownerId: input.ownerId,
          showtimeId: input.showtimeId,
          seatIds: input.seatIds,
          seatTotalCents: pricing.seatTotalCents,
          feeCents: pricing.feeCents,
          totalCents: pricing.totalCents,
          currency: CURRENCY,
          stripePaymentIntentId: pi.id,
          idempotencyKey: effectiveKey,
        });
      } catch (err) {
        if (!(err instanceof IdempotencyKeyConflictError)) throw err;
        const winner = await repo.findByOwnerIdempotencyKey(input.ownerId, effectiveKey);
        if (winner) return replayWithHoldCheck(winner, input.expectedTotalCents, input.requestId);
        throw err;
      }

      // 4. Crossing-request re-verify: if DELETE /holds removed the hold while createPaymentIntent was in flight,
      //    cancel the PaymentIntent immediately and mark the order failed. (See residual window note at top.)
      try {
        await bookings.verifyHolds({
          showtimeId: input.showtimeId,
          ownerId: input.ownerId,
          seatIds: input.seatIds,
          requestId: input.requestId,
        });
      } catch (err) {
        if (!isHoldLostError(err)) throw err;
        const cancelled = await cancelIfUnpaid(order, 'checkout_aborted_hold_lost');
        if (cancelled) throw err;
      }

      logger?.info('checkout_initiated', {
        reference: order.reference,
        userId: input.ownerId,
        showtimeId: input.showtimeId,
        seatCount: input.seatIds.length,
        amountCents: pricing.totalCents,
        paymentIntentId: pi.id,
      });
      return { created: true, ...toResponse(order, pi.clientSecret) };
    },
  };
}
