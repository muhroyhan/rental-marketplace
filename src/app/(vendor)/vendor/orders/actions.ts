"use server";

import { db } from "@/db/client";
import { requireStoreOwnership } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { listOrderLinesForVendor, type VendorOrderLineSummary } from "@/modules/order/queries";

/** Poll target for `/vendor/orders` — 30s interval, never stops (the queue is always "live"). */
export async function listVendorOrderLinesAction(): Promise<
  ActionResult<{ lines: VendorOrderLineSummary[]; nextCursor: string | null }>
> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    return listOrderLinesForVendor(db, { vendorUserId: session.user.id, limit: 50 });
  });
}
