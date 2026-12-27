import { SEAT_HOLD_TTL_MS, type HoldStore } from '../bookings/holdStore.js';
import type { Logger } from '../http/logger.js';
import type { OrderRepo } from './orderRepo.js';
import type { PaymentGateway } from './stripe.js';

/**
 * Closes abandoned `requires_payment` orders once their seat hold has ended, so an old unfinished checkout
 * never blocks the same user from releasing seats forever. Never closes a paid order: if Stripe refuses to
 * cancel the PaymentIntent, the order is left untouched for the webhook processor.
 */

/** Strictly longer than the 10-minute hold window (plus 1 minute slack). */
export const ORDER_ABANDON_AFTER_MS = SEAT_HOLD_TTL_MS + 60_000;

export interface AbandonedOrdersDeps {
  repo: OrderRepo;
  gateway: PaymentGateway;
  holds: Pick<HoldStore, 'heldBy'>;
  logger?: Logger;
  now?: () => number;
  abandonAfterMs?: number;
}

export interface AbandonedOrdersSummary {
  checked: number;
  closed: number;
  skippedHeld: number;
  skippedUnclosed: number;
}

export async function closeAbandonedOrders(deps: AbandonedOrdersDeps): Promise<AbandonedOrdersSummary> {
  const { repo, gateway, holds, logger } = deps;
  const now = deps.now ?? Date.now;
  const abandonAfterMs = deps.abandonAfterMs ?? ORDER_ABANDON_AFTER_MS;
  const cutoff = new Date(now() - abandonAfterMs);

  const orders = await repo.findAbandonedOrders(cutoff);
  let closed = 0;
  let skippedHeld = 0;
  let skippedUnclosed = 0;

  for (const order of orders) {
    const stillHeld = await holds.heldBy(order.showtimeId, order.ownerId, order.seatIds);
    if (stillHeld.length === order.seatIds.length) {
      skippedHeld += 1;
      continue;
    }

    try {
      await gateway.cancelPaymentIntent(order.stripePaymentIntentId);
      await repo.setStatus(order.id, 'failed');
      closed += 1;
      logger?.info('abandoned_order_closed', {
        reference: order.reference,
        userId: order.ownerId,
        showtimeId: order.showtimeId,
        paymentIntentId: order.stripePaymentIntentId,
      });
    } catch (err) {
      skippedUnclosed += 1;
      logger?.warn('abandoned_order_cancel_skipped', {
        reference: order.reference,
        userId: order.ownerId,
        showtimeId: order.showtimeId,
        paymentIntentId: order.stripePaymentIntentId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { checked: orders.length, closed, skippedHeld, skippedUnclosed };
}
