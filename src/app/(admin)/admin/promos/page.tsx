import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listPromoCodes } from "@/modules/promo/queries";
import { listAllStoresForAdmin, listCategories } from "@/modules/catalog/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { PromoCreateForm } from "./promo-create-form";
import { PromoList } from "./promo-list";

export const metadata: Metadata = {
  title: "Promo — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminPromosPage() {
  await requireRole("admin");
  const [promoCodes, stores, categories] = await Promise.all([
    listPromoCodes(db),
    listAllStoresForAdmin(db),
    listCategories(db),
  ]);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Promo</h1>
        <p className="text-sm text-muted-foreground">
          Scope &quot;store&quot;/&quot;category&quot; kini punya picker toko/kategori di bawah.
        </p>
      </div>

      <PromoCreateForm stores={stores} categories={categories} />

      <div className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Semua promo</h2>
        {promoCodes.length === 0 ? (
          <EmptyState title="Belum ada promo" />
        ) : (
          <PromoList
            promoCodes={promoCodes.map((p) => ({
              id: p.id,
              code: p.code,
              type: p.type,
              scope: p.scope,
              status: p.status,
              valueLabel: p.type === "percent" ? `${p.value}%` : formatRupiah(p.value),
              window: `${formatJakarta(p.startsAt)} — ${formatJakarta(p.endsAt)}`,
            }))}
          />
        )}
      </div>
    </div>
  );
}
