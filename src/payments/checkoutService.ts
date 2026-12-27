import { randomUUID } from 'node:crypto';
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
 *   app restart; derives a fresh key if a previous order with the same deterministic key was cancelled; checks
 *   `expectedTotalCents` before creating anything; and re-verifies the Redis hold right after inserting the order
 *   so a crossing `DELETE /holds` can never leave a payable order with no hold.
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
   * Finds an unused idempotency key when an earlier order with the deterministic base key was cancelled (`failed`),
   * so the same seats can get a fresh PaymentIntent after an app restart without changing the schema.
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
      //    restarted and sent a different Idempotency-Key (never creates a second PaymentIntent).
      const openOrder = await repo.findOpenOrderForSeats(input.ownerId, input.showtimeId, input.seatIds);
      if (openOrder) {
        assertExpectedTotal(input.expectedTotalCents, pricingFor(openOrder.seatTotalCents, openOrder.feeCents));
        logger?.info('checkout_replayed', {
          reference: openOrder.reference,
          userId: input.ownerId,
          showtimeId: input.showtimeId,
          seatCount: input.seatIds.length,
        });
        return replay(openOrder);
      }

      // 2. Idempotency-key replay. A cancelled (`failed`) order with the same base key is skipped so the user can
      //    start a fresh payment for the same seats even after an app restart.
      let effectiveKey = input.idempotencyKey;
      const existing = await repo.findByOwnerIdempotencyKey(input.ownerId, input.idempotencyKey);
      if (existing) {
        if (!sameSeats(existing.seatIds, input.seatIds)) throw new ApiError('idempotency_mismatch');
        if (existing.status !== 'failed') {
          assertExpectedTotal(input.expectedTotalCents, pricingFor(existing.seatTotalCents, existing.feeCents));
          logger?.info('checkout_replayed', {
            reference: existing.reference,
            userId: input.ownerId,
            showtimeId: input.showtimeId,
            seatCount: input.seatIds.length,
          });
          return replay(existing);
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

      const reference = randomUUID();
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
        // Lost the idempotency race: another request with this key won. Return its order.
        const winner = await repo.findByOwnerIdempotencyKey(input.ownerId, effectiveKey);
        if (winner) return replay(winner);
        throw err;
      }

      // 4. Crossing-request protection: if DELETE /holds ran while createPaymentIntent was in flight, re-checking
      //    after the order row is committed catches the missing hold and cancels the PaymentIntent immediately.
      try {
        await bookings.verifyHolds({
          showtimeId: input.showtimeId,
          ownerId: input.ownerId,
          seatIds: input.seatIds,
          requestId: input.requestId,
        });
      } catch (err) {
        if (err instanceof ApiError && (err.code === 'seat_not_held' || err.code === 'seat_taken' || err.code === 'showtime_cancelled')) {
          try {
            await gateway.cancelPaymentIntent(pi.id);
            await repo.setStatus(order.id, 'failed');
            logger?.info('checkout_aborted_hold_lost', {
              reference: order.reference,
              userId: input.ownerId,
              showtimeId: input.showtimeId,
              paymentIntentId: pi.id,
            });
            throw err;
          } catch (cancelErr) {
            if (cancelErr === err) throw cancelErr;
            // Stripe refused to cancel (the payment already succeeded or is moving): keep the order open so the
            // webhook processor either books the seats or issues an automatic refund.
            logger?.warn('checkout_abort_cancel_failed', {
              reference: order.reference,
              userId: input.ownerId,
              showtimeId: input.showtimeId,
              paymentIntentId: pi.id,
              reason: cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
            });
          }
        } else {
          throw err;
        }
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
