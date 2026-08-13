"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { requireStoreOwnership } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { markNotificationRead, markAllNotificationsRead } from "@/modules/notification/service";

/**
 * `recipientId` for vendor-facing jobs is a `store.id`, not the owner's `user.id` (the
 * quirk documented on `notification.recipientId`) — so every mutation here resolves the
 * caller's owned stores first, same as the page's own read.
 */
async function ownedStoreIds(userId: string): Promise<string[]> {
  const stores = await listStoresForOwner(db, userId);
  return stores.map((store) => store.id);
}

export async function markVendorNotificationReadAction(notificationId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const storeIds = await ownedStoreIds(session.user.id);
    await markNotificationRead(db, { notificationId, recipientIds: storeIds });
    revalidatePath("/vendor/notifications");
  });
}

export async function markAllVendorNotificationsReadAction(): Promise<ActionResult<{ marked: number }>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const storeIds = await ownedStoreIds(session.user.id);
    const marked = await markAllNotificationsRead(db, { recipientIds: storeIds });
    revalidatePath("/vendor/notifications");
    return { marked };
  });
}
