"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { markNotificationRead, markAllNotificationsRead } from "@/modules/notification/service";

export async function markNotificationReadAction(notificationId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    await markNotificationRead(db, { notificationId, recipientIds: [session.user.id] });
    revalidatePath("/account/notifications");
  });
}

export async function markAllNotificationsReadAction(): Promise<ActionResult<{ marked: number }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const marked = await markAllNotificationsRead(db, { recipientIds: [session.user.id] });
    revalidatePath("/account/notifications");
    return { marked };
  });
}
