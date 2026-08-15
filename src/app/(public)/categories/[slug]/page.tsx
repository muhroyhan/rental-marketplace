import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { env } from "@/env";
import { listCategories, listItems } from "@/modules/catalog/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { ItemGrid } from "@/components/renthub/item-grid";
import { jsonLd, breadcrumbList, itemList } from "@/lib/structured-data";
import { enrichItemsWithTrustSignals } from "@/lib/enrich-items";

type Props = { params: Promise<{ slug: string }> };

async function findCategory(slug: string) {
  const categories = await listCategories(db);
  return categories.find((category) => category.slug === slug) ?? null;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const category = await findCategory(slug);
  if (!category) return {};

  const url = `${env.APP_URL}/categories/${slug}`;
  const description = `Sewa ${category.name} dari toko-toko terpercaya di RentHub.`;

  return {
    title: `Sewa ${category.name} — RentHub`,
    description,
    alternates: { canonical: url },
    openGraph: { title: `Sewa ${category.name}`, description, url, type: "website" },
  };
}

export default async function CategoryPage({ params }: Props) {
  const { slug } = await params;
  const category = await findCategory(slug);
  if (!category) notFound();

  const { items } = await listItems(db, { categorySlug: slug, limit: 24 });
  const itemsWithTrustSignals = await enrichItemsWithTrustSignals(db, items);

  const url = `${env.APP_URL}/categories/${slug}`;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 md:py-10">
      <script
        {...jsonLd(
          breadcrumbList([
            { name: "Beranda", url: env.APP_URL },
            { name: category.name, url },
          ]),
        )}
      />
      {items.length > 0 && (
        <script
          {...jsonLd(
            itemList({
              name: category.name,
              items: items.map((item) => ({ name: item.name, url: `${env.APP_URL}/items/${item.slug}` })),
            }),
          )}
        />
      )}

      <h1 className="font-heading text-2xl font-semibold md:text-3xl">Sewa {category.name}</h1>

      {items.length === 0 ? (
        <EmptyState title="Belum ada item di kategori ini" />
      ) : (
        <ItemGrid items={itemsWithTrustSignals} />
      )}
    </div>
  );
}
