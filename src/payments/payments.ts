import { z } from 'zod';
import { SeatIdsBodySchema } from '../bookings/booking.js';

/**
 * Checkout API contract (ADR 0019). The server computes every price in whole pence and formats every display
 * string (subtotal, fee, total), so the app never does money maths (RULES A3).
 */

export const CheckoutBodySchema = SeatIdsBodySchema.extend({
  /** Optional so older app versions keep working. When sent, mismatch returns 409 `price_changed`. */
  expectedTotalCents: z.number().int().nonnegative().optional(),
});
export type CheckoutBody = z.output<typeof CheckoutBodySchema>;

export const PreviewSeatSchema = z.strictObject({
  seatId: z.uuid(),
  row: z.string().regex(/^[A-Z]$/),
  number: z.number().int().positive(),
});

export const CheckoutPreviewResponseSchema = z.strictObject({
  showtimeId: z.uuid(),
  seats: z.array(PreviewSeatSchema),
  seatTotalCents: z.number().int().nonnegative(),
  seatTotalFormatted: z.string(),
  feeCents: z.number().int().nonnegative(),
  feeFormatted: z.string(),
  totalCents: z.number().int().nonnegative(),
  totalFormatted: z.string(),
  currency: z.string(),
  /** Live remaining hold time (ms) from Redis PTTL; never extends the hold. */
  expiresInMs: z.number().int().nonnegative(),
});
export type CheckoutPreviewResponse = z.infer<typeof CheckoutPreviewResponseSchema>;

export const CheckoutResponseSchema = z.strictObject({
  /** The order id; becomes `bookings.reference` on success. */
  reference: z.uuid(),
  showtimeId: z.uuid(),
  seatIds: z.array(z.uuid()),
  /** The seat subtotal, the fee and the total, in whole pence. */
  seatTotalCents: z.number().int().nonnegative(),
  seatTotalFormatted: z.string(),
  feeCents: z.number().int().nonnegative(),
  feeFormatted: z.string(),
  totalCents: z.number().int().nonnegative(),
  totalFormatted: z.string(),
  currency: z.string(),
  /** For the native PaymentSheet (P2). `null` once the PaymentIntent can no longer be confirmed. */
  clientSecret: z.string().nullable(),
  /** The order status (`requires_payment` | `succeeded` | `refunded` | `failed`), for the client. */
  status: z.string(),
});
export type CheckoutResponse = z.infer<typeof CheckoutResponseSchema>;

export const CancelOrderResponseSchema = z.strictObject({
  reference: z.uuid(),
  status: z.enum(['canceled', 'failed', 'refunded']),
  released: z.array(z.uuid()),
});
export type CancelOrderResponse = z.infer<typeof CancelOrderResponseSchema>;
