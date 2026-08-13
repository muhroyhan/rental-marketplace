"use server";

import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { NotFoundError } from "@/lib/errors";
import { loadOrderDetail } from "./data";
import type { SerializedOrder } from "./types";

/** Poll target for the order detail page — 20s interval, stops once every line is terminal (UI plan §6/§12). */
export async function getOrderStatusAction(orderId: string): Promise<ActionResult<SerializedOrder>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const order = await loadOrderDetail(orderId, session.user.id);
    if (!order) throw new NotFoundError("order", orderId);
    return order;
  });
}
