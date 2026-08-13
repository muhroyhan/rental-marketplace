import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { env } from "@/env";
import { listCategories, listItems } from "@/modules/catalog/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { ItemGrid } from "@/components/renthub/item-grid";
import { jsonLd, breadcrumbList, itemList } from "@/lib/structured-data";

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
  const [categories, featured] = await Promise.all([listCategories(db), listItems(db, { limit: 8 })]);

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-4 py-10">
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

      <section className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold">Sewa barang apa saja, kapan saja</h1>
        <p className="text-muted-foreground">
          Dari kamera sampai alat pesta — sewa dari toko terpercaya di sekitar Anda.
        </p>
      </section>

      <section aria-labelledby="categories-heading" className="flex flex-col gap-4">
        <h2 id="categories-heading" className="text-xl font-semibold">
          Kategori
        </h2>
        {categories.length === 0 ? (
          <EmptyState title="Belum ada kategori" />
        ) : (
          <ul className="flex flex-wrap gap-2">
            {categories.map((category) => (
              <li key={category.id}>
                <Link
                  href={`/categories/${category.slug}`}
                  className="rounded-full border border-border px-4 py-1.5 text-sm hover:bg-muted"
                >
                  {category.name}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="featured-heading" className="flex flex-col gap-4">
        <h2 id="featured-heading" className="text-xl font-semibold">
          Item unggulan
        </h2>
        {featured.items.length === 0 ? (
          <EmptyState title="Belum ada item yang dipublikasikan" />
        ) : (
          <ItemGrid items={featured.items} />
        )}
      </section>
    </div>
  );
}
