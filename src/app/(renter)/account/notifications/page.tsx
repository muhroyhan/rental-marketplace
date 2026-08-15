import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listNotificationsForRecipients } from "@/modules/notification/queries";
import { notificationEntityOf, notificationLinkFor } from "@/modules/notification/link";
import { NotificationInbox } from "@/components/renthub/notification-inbox";
import { formatJakarta } from "@/lib/time";
import { markNotificationReadAction, markAllNotificationsReadAction } from "./actions";

export const metadata: Metadata = {
  title: "Notifikasi — RentHub",
  robots: { index: false, follow: false },
};

export default async function RenterNotificationsPage() {
  const session = await requireSession();
  const { notifications } = await listNotificationsForRecipients(db, [session.user.id]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Notifikasi</h1>
      <NotificationInbox
        items={notifications.map((row) => ({
          id: row.id,
          title: row.title,
          body: row.body,
          isRead: row.readAt !== null,
          createdAtLabel: formatJakarta(row.createdAt),
          // Audit U1.20 — resolved here, once, where the audience is known statically.
          href: notificationLinkFor(notificationEntityOf(row), "renter"),
        }))}
        onMarkRead={markNotificationReadAction}
        onMarkAllRead={markAllNotificationsReadAction}
      />
    </div>
  );
}
