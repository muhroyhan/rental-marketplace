import type { Metadata } from "next";
import Link from "next/link";
import Image from "next/image";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listStoresForOwner, listItemsForStore } from "@/modules/catalog/queries";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/renthub/empty-state";
import { formatRupiah } from "@/lib/money";

export const metadata: Metadata = {
  title: "Item Saya — RentHub",
  robots: { index: false, follow: false },
};

export default async function VendorItemsPage() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) redirect("/vendor/stores/new");

  const items = await listItemsForStore(db, { storeId: stores[0].id });

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Item Saya</h1>
        <Button render={<Link href="/vendor/items/new" />}>Tambah item</Button>
      </div>

      {items.length === 0 ? (
        <EmptyState title="Belum ada item" description="Tambahkan item pertama Anda untuk mulai disewa." />
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
          {items.map((item) => (
            <Link key={item.id} href={`/vendor/items/${item.id}/edit`}>
              <Card className="h-full transition-colors hover:bg-muted">
                <CardContent className="flex flex-col gap-2 py-3">
                  <div className="relative aspect-square overflow-hidden rounded-lg bg-muted">
                    {item.imageUrl && (
                      <Image src={item.imageUrl} alt={item.name} fill sizes="25vw" className="object-cover" />
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="line-clamp-1 text-sm font-medium">{item.name}</span>
                    <div className="flex items-center justify-between">
                      <Badge variant={item.isPublished ? "success" : "outline"}>
                        {item.isPublished ? "Terpublikasi" : "Draft"}
                      </Badge>
                      {item.cheapestPrice !== null && (
                        <span className="text-xs font-medium">{formatRupiah(item.cheapestPrice)}</span>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
