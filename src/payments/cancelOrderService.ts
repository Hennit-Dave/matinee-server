import type { BookingService } from '../bookings/bookingService.js';
import { ApiError } from '../http/errors.js';
import type { Logger } from '../http/logger.js';
import type { OrderRepo } from './orderRepo.js';
import type { CancelOrderResponse } from './payments.js';
import type { PaymentGateway } from './stripe.js';

/**
 * Cancels an unpaid `requires_payment` order BEFORE releasing its seats:
 *  1. Ask Stripe to cancel the PaymentIntent first.
 *  2. Mark the order `failed` (terminal, so late events cannot confirm it).
 *  3. Release the seats from Redis.
 *
 * If Stripe refuses because the payment already succeeded or is processing, the order and seats are kept and
 * `409 payment_in_progress` is returned so the app moves into confirmation polling.
 */

export interface CancelOrderInput {
  reference: string;
  ownerId: string;
  requestId?: string;
}

export interface CancelOrderService {
  cancel(input: CancelOrderInput): Promise<CancelOrderResponse>;
}

export interface CancelOrderServiceDeps {
  repo: OrderRepo;
  gateway: PaymentGateway;
  bookings: Pick<BookingService, 'releaseHolds'>;
  logger?: Logger;
}

export function createCancelOrderService(deps: CancelOrderServiceDeps): CancelOrderService {
  const { repo, gateway, bookings, logger } = deps;

  return {
    async cancel({ reference, ownerId, requestId }) {
      const order = await repo.findByReference(reference);
      if (!order || order.ownerId !== ownerId) throw new ApiError('not_found');

      if (order.status === 'succeeded') {
        throw new ApiError('payment_in_progress');
      }
      if (order.status === 'failed') {
        // Retry releasing seats in case Redis was down the first time this order was cancelled.
        const { released } = await bookings.releaseHolds({
          showtimeId: order.showtimeId,
          ownerId,
          seatIds: order.seatIds,
          requestId,
        });
        return { reference: order.reference, status: 'failed', released };
      }
      if (order.status === 'refunded') {
        return { reference: order.reference, status: 'refunded', released: [] };
      }

      try {
        await gateway.cancelPaymentIntent(order.stripePaymentIntentId);
      } catch (err) {
        let intent;
        try {
          intent = await gateway.retrievePaymentIntent(order.stripePaymentIntentId);
        } catch (retrieveErr) {
          throw new ApiError('payment_unavailable', {
            reason: retrieveErr instanceof Error ? retrieveErr.message : String(retrieveErr),
          });
        }
        if (intent.status !== 'canceled') {
          logger?.warn('order_cancel_refused_in_progress', {
            requestId,
            reference: order.reference,
            userId: ownerId,
            showtimeId: order.showtimeId,
            paymentIntentId: order.stripePaymentIntentId,
            reason: err instanceof Error ? err.message : String(err),
          });
          throw new ApiError('payment_in_progress');
        }
      }

      await repo.setStatus(order.id, 'failed');
      const { released } = await bookings.releaseHolds({
        showtimeId: order.showtimeId,
        ownerId,
        seatIds: order.seatIds,
        requestId,
      });

      logger?.info('order_canceled', {
        requestId,
        reference: order.reference,
        userId: ownerId,
        showtimeId: order.showtimeId,
        paymentIntentId: order.stripePaymentIntentId,
        seatCount: released.length,
      });

      return { reference: order.reference, status: 'canceled', released };
    },
  };
}
