import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { env } from "@/env";
import { listCategories, listItems } from "@/modules/catalog/queries";
import { listActivePlatformPromos } from "@/modules/promo/queries";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/renthub/empty-state";
import { CategoryIcon } from "@/components/renthub/category-icon";
import { PromoBanner } from "@/components/renthub/promo-banner";
import { LoadMoreItems } from "@/components/renthub/load-more-items";
import { jsonLd, breadcrumbList, itemList } from "@/lib/structured-data";
import { enrichItemsWithTrustSignals } from "@/lib/enrich-items";

const DESCRIPTION = "Cari dan sewa barang dari toko-toko terpercaya di seluruh Indonesia.";

export const metadata: Metadata = {
  title: "RentHub — Sewa Barang Apa Saja, Kapan Saja",
  description: DESCRIPTION,
  alternates: { canonical: env.APP_URL },
  openGraph: {
    title: "RentHub",
    description: DESCRIPTION,
    url: env.APP_URL,
    siteName: "RentHub",
    type: "website",
  },
  twitter: { card: "summary_large_image", title: "RentHub", description: DESCRIPTION },
};

export default async function LandingPage() {
  const [categories, featured, platformPromos] = await Promise.all([
    listCategories(db),
    listItems(db, { limit: 8 }),
    listActivePlatformPromos(db, 1),
  ]);

  const featuredWithTrustSignals = await enrichItemsWithTrustSignals(db, featured.items);
  const promo = platformPromos[0] ?? null;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-12 px-4 py-10 md:py-14">
      <script {...jsonLd(breadcrumbList([{ name: "Beranda", url: env.APP_URL }]))} />
      {featured.items.length > 0 && (
        <script
          {...jsonLd(
            itemList({
              name: "Item unggulan",
              items: featured.items.map((item) => ({ name: item.name, url: `${env.APP_URL}/items/${item.slug}` })),
            }),
          )}
        />
      )}

      <section className="flex flex-col items-start gap-4">
        <h1 className="max-w-2xl font-heading text-4xl leading-tight font-semibold text-balance md:text-5xl">
          Sewa barang apa saja, kapan saja
        </h1>
        <p className="max-w-lg text-base text-muted-foreground text-balance">
          Dari kamera sampai alat pesta — sewa dari toko terpercaya di sekitar Anda.
        </p>
        <Button nativeButton={false} render={<Link href="/search" />} size="lg" className="mt-2">
          Cari barang sekarang
        </Button>
      </section>

      {/* Design audit (Phase 6.5 finding #9) — home had no promo banner at all. */}
      {promo && <PromoBanner promo={promo} />}

      {/* Design audit (Phase 6.5 finding #10 / Phase 8 conformance sweep) — sections previously
          sat on one continuous white canvas with only vertical gap between them, so section
          boundaries only read via whitespace. A muted panel per section gives each one a
          legible edge without adding a border rule, matching the "stacked card" rhythm the
          benchmark marketplaces use. */}
      <section aria-labelledby="categories-heading" className="flex flex-col gap-4 rounded-2xl bg-muted/50 p-6">
        <h2 id="categories-heading" className="text-xl font-semibold">
          Kategori
        </h2>
        {categories.length === 0 ? (
          <EmptyState title="Belum ada kategori" />
        ) : (
          // Design audit (Phase 6.5 finding #9) — was a flat pill-wrap list; benchmark
          // marketplaces use an icon grid as the primary "browse by category" entry point.
          <ul className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
            {categories.map((category) => (
              <li key={category.id}>
                <Link
                  href={`/categories/${category.slug}`}
                  className="flex flex-col items-center gap-2 rounded-xl p-3 text-center transition-colors hover:bg-primary/5 hover:text-primary"
                >
                  <span className="flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                    <CategoryIcon name={category.name} className="size-6" />
                  </span>
                  <span className="line-clamp-2 text-xs font-medium">{category.name}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="featured-heading" className="flex flex-col gap-4 rounded-2xl bg-muted/50 p-6">
        <h2 id="featured-heading" className="text-xl font-semibold">
          Item unggulan
        </h2>
        {featured.items.length === 0 ? (
          <EmptyState title="Belum ada item yang dipublikasikan" />
        ) : (
          // Design audit (Phase 6.5 finding #9) — "feed rekomendasi tanpa akhir": a fixed
          // 8-item grid with no way to see more. `LoadMoreItems` hydrates with the same 8
          // items SSR already rendered, then paginates via `listItems`'s existing cursor.
          <LoadMoreItems initialItems={featuredWithTrustSignals} initialCursor={featured.nextCursor} />
        )}
      </section>
    </div>
  );
}
