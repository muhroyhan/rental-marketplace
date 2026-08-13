"use server";

import { db } from "@/db/client";
import { getAvailableQty } from "@/modules/availability/service";
import type { Period } from "@/modules/availability/period";
import { toActionResult, type ActionResult } from "@/lib/action-result";

/** Backs `AvailabilityDateRangePicker`'s live-qty check — item detail page and (later) cart line edit. */
export async function getAvailableQtyAction(input: {
  itemId: string;
  period: Period;
}): Promise<ActionResult<number>> {
  return toActionResult(() => getAvailableQty(db, input));
}
