"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ConflictError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import { getDefaultGateway } from "@/integrations/payment/gateway";
import * as cartQueries from "@/modules/cart/queries";
import * as orderService from "@/modules/order/service";
import * as paymentService from "@/modules/payment/service";
import { order } from "@/db/schema/order";
import { eq } from "drizzle-orm";

export type PlaceOrderResult = {
  orderId: string;
  paymentIntentId: string;
  amountDue: bigint;
  balancePortion: bigint;
  gatewayPortion: bigint;
  gatewayState: "awaiting_gateway" | "pending";
};

/**
 * Place the order, then ask the gateway for a charge.
 *
 * The charge is requested AFTER `checkout` resolves, never inside it: `checkout` runs in a
 * SERIALIZABLE transaction with a retry loop, and `withSerializableRetry`'s contract says an
 * external call inside it would be re-issued on every retry — creating two charges for one
 * cart (see the doc comment on `availability/service.withSerializableRetry`).
 */
export async function placeOrderAction(): Promise<ActionResult<PlaceOrderResult>> {
  return toActionResult(async () => {
    const session = await requireSession();

    const cartRow = await cartQueries.getActiveCartForUser(db, session.user.id);
    if (!cartRow) throw new NotFoundError("cart", session.user.id);

    // `checkout` re-checks `cartRow.renterId !== input.renterId` internally too; the cart
    // here is already derived from the session, so neither layer trusts a client-sent id.
    const result = await orderService.checkout(db, {
      cartId: cartRow.id,
      renterId: session.user.id,
    });

    const charge = await paymentService.requestGatewayCharge(
      db,
      getDefaultGateway(),
      result.paymentIntentId,
    );

    revalidatePath("/cart");
    revalidatePath("/orders");

    return {
      orderId: result.orderId,
      paymentIntentId: result.paymentIntentId,
      amountDue: result.amountDue,
      balancePortion: result.balancePortion,
      gatewayPortion: result.gatewayPortion,
      gatewayState: charge.state,
    };
  });
}

async function assertOwnsOrder(orderId: string, renterId: string): Promise<void> {
  const [row] = await db.select({ renterId: order.renterId }).from(order).where(eq(order.id, orderId));
  if (!row) throw new NotFoundError("order", orderId);
  if (row.renterId !== renterId) throw new UnauthorizedError("Order ini bukan milik Anda");
}

export type PaymentStatus = {
  paymentIntentId: string;
  state: "pending" | "awaiting_gateway" | "succeeded" | "failed" | "cancelled" | "expired";
  amount: bigint;
  expiresAt: Date;
};

/** Poll target for the payment page (UI plan §6 — 4s interval, stops on a terminal state). */
export async function getPaymentStatusAction(input: {
  orderId: string;
  paymentIntentId: string;
}): Promise<ActionResult<PaymentStatus>> {
  return toActionResult(async () => {
    const session = await requireSession();
    await assertOwnsOrder(input.orderId, session.user.id);

    const intent = await paymentService.getPaymentIntent(db, input.paymentIntentId);
    if (!intent) throw new NotFoundError("paymentIntent", input.paymentIntentId);
    if (intent.orderId !== input.orderId) {
      throw new ConflictError("Payment intent tidak cocok dengan order ini");
    }

    return {
      paymentIntentId: intent.id,
      state: intent.state,
      amount: intent.amount,
      expiresAt: intent.expiresAt,
    };
  });
}

/** "Bayar lagi" — retires the dead intent and charges the replacement. */
export async function retryPaymentAction(
  orderId: string,
): Promise<ActionResult<{ paymentIntentId: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    await assertOwnsOrder(orderId, session.user.id);

    const paymentIntentId = await paymentService.retryPayment(db, { orderId, renterId: session.user.id });
    await paymentService.requestGatewayCharge(db, getDefaultGateway(), paymentIntentId);

    revalidatePath(`/checkout/${orderId}/payment`);
    return { paymentIntentId };
  });
}
