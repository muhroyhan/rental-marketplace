import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { listActivePromoCodesForStore } from "@/modules/promo/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";

export const metadata: Metadata = { title: "Promo Toko — RentHub", robots: { index: false, follow: false } };

export default async function VendorPromosPage() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) redirect("/vendor/stores/new");
  const promos = await listActivePromoCodesForStore(db, stores[0].id);
  return <div className="flex flex-col gap-6"><div><h1 className="text-2xl font-semibold">Promo toko</h1><p className="text-sm text-muted-foreground">Promo aktif yang secara khusus berlaku untuk toko ini.</p></div>{promos.length === 0 ? <EmptyState title="Tidak ada promo aktif untuk toko ini" /> : <div className="flex flex-col gap-2">{promos.map((promo) => <Card key={promo.id}><CardContent className="flex items-center justify-between py-3"><div><p className="font-medium">{promo.code}</p><p className="text-sm text-muted-foreground">{promo.type === "percent" ? `${promo.value}%` : formatRupiah(promo.value)} · {formatJakarta(promo.startsAt)} — {formatJakarta(promo.endsAt)}</p></div><Badge variant="success">Aktif</Badge></CardContent></Card>)}</div>}</div>;
}
