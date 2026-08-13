import type { MetadataRoute } from "next";
import { db } from "@/db/client";
import { env } from "@/env";
import { collectSitemapEntries } from "@/modules/order/maintenance";
import { listCategories, listPublicStoreSlugs } from "@/modules/catalog/queries";

/**
 * Native Next.js sitemap — calls the same `collectSitemapEntries` the old `generateSitemap`
 * Inngest job used to call, but directly and synchronously instead of through a nightly
 * cron that discarded its own result (UI plan §2.6). No cron needed: Next serves this at
 * `/sitemap.xml` per-request.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [items, categories, stores] = await Promise.all([
    collectSitemapEntries(db),
    listCategories(db),
    listPublicStoreSlugs(db),
  ]);

  return [
    { url: env.APP_URL, changeFrequency: "daily", priority: 1 },
    ...categories.map((category) => ({
      url: `${env.APP_URL}/categories/${category.slug}`,
      changeFrequency: "daily" as const,
      priority: 0.6,
    })),
    ...stores.map((storeRow) => ({
      url: `${env.APP_URL}/stores/${storeRow.slug}`,
      lastModified: storeRow.updatedAt,
      changeFrequency: "weekly" as const,
      priority: 0.5,
    })),
    ...items.map((entry) => ({
      url: `${env.APP_URL}/items/${entry.slug}`,
      lastModified: entry.updatedAt,
      changeFrequency: "weekly" as const,
      priority: 0.8,
    })),
  ];
}
