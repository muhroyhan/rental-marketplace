import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireStoreOwnership } from "@/lib/session";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { listNotificationsForRecipients } from "@/modules/notification/queries";
import { notificationEntityOf, notificationLinkFor } from "@/modules/notification/link";
import { NotificationInbox } from "@/components/renthub/notification-inbox";
import { formatJakarta } from "@/lib/time";
import { markVendorNotificationReadAction, markAllVendorNotificationsReadAction } from "./actions";

export const metadata: Metadata = {
  title: "Notifikasi — Vendor RentHub",
  robots: { index: false, follow: false },
};

export default async function VendorNotificationsPage() {
  const session = await requireStoreOwnership();
  const stores = await listStoresForOwner(db, session.user.id);
  const { notifications } = await listNotificationsForRecipients(db, stores.map((store) => store.id));

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Notifikasi</h1>
      <NotificationInbox
        items={notifications.map((row) => ({
          id: row.id,
          title: row.title,
          body: row.body,
          isRead: row.readAt !== null,
          createdAtLabel: formatJakarta(row.createdAt),
          // Audit U1.20 — resolved here, once, where the audience is known statically.
          href: notificationLinkFor(notificationEntityOf(row), "vendor"),
        }))}
        onMarkRead={markVendorNotificationReadAction}
        onMarkAllRead={markAllVendorNotificationsReadAction}
      />
    </div>
  );
}
