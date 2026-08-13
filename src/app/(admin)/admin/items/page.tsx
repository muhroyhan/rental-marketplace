import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listAllItemsForAdmin } from "@/modules/catalog/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { ItemModerationList } from "./item-moderation-list";

export const metadata: Metadata = {
  title: "Moderasi Item — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminItemsPage() {
  await requireRole("admin");
  const { items } = await listAllItemsForAdmin(db);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Item</h1>

      {items.length === 0 ? (
        <EmptyState title="Belum ada item" />
      ) : (
        <ItemModerationList items={items} />
      )}
    </div>
  );
}
