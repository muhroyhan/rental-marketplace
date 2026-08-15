import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { env } from "@/env";
import { getStoreBySlug, getStoreTrustStats, listItems } from "@/modules/catalog/queries";
import { getStoreRating } from "@/modules/dispute/review";
import { EmptyState } from "@/components/renthub/empty-state";
import { ItemGrid } from "@/components/renthub/item-grid";
import { StoreRatingBadge, StoreTrustLine } from "@/components/renthub/store-rating";
import { jsonLd, breadcrumbList, localBusiness } from "@/lib/structured-data";
import { enrichItemsWithTrustSignals } from "@/lib/enrich-items";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const store = await getStoreBySlug(db, slug);
  if (!store) return {};

  const url = `${env.APP_URL}/stores/${slug}`;
  const description = store.description ?? `Toko ${store.name} di ${store.city}, ${store.province}.`;

  return {
    title: `${store.name} — RentHub`,
    description,
    alternates: { canonical: url },
    openGraph: { title: store.name, description, url, type: "website" },
  };
}

/** Initials avatar — `store` has no logo column in M1 (UI plan §10's flagged schema gap). */
function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");
}

export default async function StorePage({ params }: Props) {
  const { slug } = await params;
  const store = await getStoreBySlug(db, slug);
  if (!store) notFound();

  const [{ items }, storeRating, trustStats] = await Promise.all([
    listItems(db, { storeId: store.id, limit: 24 }),
    // Audit U1.5 — one call for the whole page, not once per item card: every card on this
    // page shares the same store, so repeating the badge per item would be noise, not signal.
    getStoreRating(db, store.id),
    getStoreTrustStats(db, store.id),
  ]);
  const itemsWithTrustSignals = await enrichItemsWithTrustSignals(db, items);
  const url = `${env.APP_URL}/stores/${slug}`;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 md:py-10">
      <script
        {...jsonLd(
          breadcrumbList([
            { name: "Beranda", url: env.APP_URL },
            { name: store.name, url },
          ]),
        )}
      />
      <script
        {...jsonLd(
          localBusiness({
            name: store.name,
            description: store.description,
            url,
            city: store.city,
            province: store.province,
          }),
        )}
      />

      <div className="flex items-center gap-4 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
        <div className="flex size-16 shrink-0 items-center justify-center rounded-full bg-primary/10 text-lg font-semibold text-primary">
          {initials(store.name)}
        </div>
        <div className="flex flex-col gap-0.5">
          <h1 className="font-heading text-2xl font-semibold md:text-3xl">{store.name}</h1>
          <p className="text-sm text-muted-foreground">
            {store.city}, {store.province}
          </p>
          <StoreRatingBadge rating={storeRating} />
          <StoreTrustLine createdAt={store.createdAt} stats={trustStats} />
        </div>
      </div>

      {store.description && <p className="text-sm text-muted-foreground">{store.description}</p>}

      <h2 className="text-xl font-semibold">Item dari toko ini</h2>
      {itemsWithTrustSignals.length === 0 ? (
        <EmptyState title="Toko ini belum punya item yang dipublikasikan" />
      ) : (
        <ItemGrid items={itemsWithTrustSignals} />
      )}
    </div>
  );
}
