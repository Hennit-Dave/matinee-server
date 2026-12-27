import { SEAT_HOLD_TTL_MS, type HoldStore } from '../bookings/holdStore.js';
import type { Logger } from '../http/logger.js';
import type { OrderRepo } from './orderRepo.js';
import type { PaymentGateway } from './stripe.js';

/**
 * Closes abandoned `requires_payment` orders once their seat hold has ended, so an old unfinished checkout
 * never blocks the same user from releasing seats forever. Never closes a paid order: when Stripe refuses to
 * cancel the PaymentIntent, we retrieve it — if already canceled we close the order, otherwise we leave it
 * untouched and log clearly. Paginates with a `(createdAt, id)` cursor so uncloseable orders never fill the
 * batch limit and starve orders behind them.
 */

/** Strictly longer than the 10-minute hold window (plus 1 minute slack). */
export const ORDER_ABANDON_AFTER_MS = SEAT_HOLD_TTL_MS + 60_000;
export const ABANDONED_ORDERS_BATCH_SIZE = 50;

export interface AbandonedOrdersDeps {
  repo: OrderRepo;
  gateway: PaymentGateway;
  holds: Pick<HoldStore, 'heldBy'>;
  logger?: Logger;
  now?: () => number;
  abandonAfterMs?: number;
  batchSize?: number;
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
  const batchSize = deps.batchSize ?? ABANDONED_ORDERS_BATCH_SIZE;
  const cutoff = new Date(now() - abandonAfterMs);

  let checked = 0;
  let closed = 0;
  let skippedHeld = 0;
  let skippedUnclosed = 0;
  let after: { createdAt: Date; id: string } | undefined;

  for (;;) {
    const orders = await repo.findAbandonedOrders(cutoff, batchSize, after);
    if (orders.length === 0) break;

    for (const order of orders) {
      checked += 1;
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
        let retrievedStatus: string | undefined;
        try {
          retrievedStatus = (await gateway.retrievePaymentIntent(order.stripePaymentIntentId)).status;
        } catch (retrieveErr) {
          skippedUnclosed += 1;
          logger?.warn('abandoned_order_cancel_skipped', {
            reference: order.reference,
            userId: order.ownerId,
            showtimeId: order.showtimeId,
            paymentIntentId: order.stripePaymentIntentId,
            reason: retrieveErr instanceof Error ? retrieveErr.message : String(retrieveErr),
          });
          continue;
        }

        if (retrievedStatus === 'canceled') {
          await repo.setStatus(order.id, 'failed');
          closed += 1;
          logger?.info('abandoned_order_closed', {
            reference: order.reference,
            userId: order.ownerId,
            showtimeId: order.showtimeId,
            paymentIntentId: order.stripePaymentIntentId,
            note: 'already_canceled_in_stripe',
          });
        } else {
          skippedUnclosed += 1;
          logger?.warn(
            retrievedStatus === 'succeeded' ? 'abandoned_order_paid_unresolved' : 'abandoned_order_cancel_skipped',
            {
              reference: order.reference,
              userId: order.ownerId,
              showtimeId: order.showtimeId,
              paymentIntentId: order.stripePaymentIntentId,
              note: `stripe_status=${retrievedStatus}`,
              reason: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
    }

    if (orders.length < batchSize) break;
    const last = orders[orders.length - 1]!;
    after = { createdAt: last.createdAt, id: last.id };
  }

  return { checked, closed, skippedHeld, skippedUnclosed };
}
