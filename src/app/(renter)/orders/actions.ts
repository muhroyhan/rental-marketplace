"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { previewRenterCancelRefund, renterCancel } from "@/modules/order/service";
import type { RefundBreakdown } from "@/modules/refund/policy";

/**
 * `previewRenterCancelRefund`/`renterCancel` already check `order.renterId` themselves
 * (unlike `cart.service`'s three unchecked mutations) — this action's only job is
 * authentication, passing `session.user.id` in as `renterId` for the service to verify.
 */
export async function previewRefundAction(orderLineId: string): Promise<ActionResult<RefundBreakdown>> {
  return toActionResult(async () => {
    const session = await requireSession();
    return previewRenterCancelRefund(db, { orderLineId, renterId: session.user.id });
  });
}

export async function cancelLineAction(
  orderId: string,
  orderLineId: string,
): Promise<ActionResult<{ refunded: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const refunded = await renterCancel(db, { orderLineId, renterId: session.user.id });
    revalidatePath(`/orders/${orderId}`);
    revalidatePath("/orders");
    return { refunded: refunded.toString() };
  });
}
