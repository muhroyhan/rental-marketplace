import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { db } from "@/db/client";
import { env } from "@/env";
import { getItemBySlug, getStoreTrustStats } from "@/modules/catalog/queries";
import { recordItemView } from "@/modules/catalog/service";
import { cheapestTier } from "@/modules/pricing/policy";
import { getAvailableQty } from "@/modules/availability/service";
import { getStoreRating, listItemReviews } from "@/modules/dispute/review";
import { formatRupiah } from "@/lib/money";
import { addHours } from "@/lib/time";
import { ImageGallery } from "@/components/renthub/image-gallery";
import { AddToCartPanel } from "@/components/renthub/add-to-cart-panel";
import { StoreRatingBadge, StoreTrustLine, ItemReviewList } from "@/components/renthub/store-rating";
import { jsonLd, breadcrumbList, productWithOffer } from "@/lib/structured-data";
import { getSession } from "@/lib/session";
import { listUserAddresses } from "@/modules/identity/queries";
import { STICKY_CTA_EXTRA_PB_MOBILE } from "@/components/renthub/page-shell";
import { cn } from "@/lib/utils";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const item = await getItemBySlug(db, slug);
  if (!item) return {};

  const tier = cheapestTier(item.rentalPriceTiers);
  const priceText = tier ? formatRupiah(tier.pricePerUnit) : "";
  const description = item.description ?? `Sewa ${item.name} dari ${item.storeName} di ${item.storeCity}.`;
  const url = `${env.APP_URL}/items/${item.slug}`;
  const image = item.images[0]?.url;

  return {
    title: `Sewa ${item.name}${priceText ? ` mulai ${priceText}` : ""} — RentHub`,
    description,
    alternates: { canonical: url },
    openGraph: { title: item.name, description, url, images: image ? [image] : undefined, type: "website" },
    twitter: { card: "summary_large_image", title: item.name, description, images: image ? [image] : undefined },
  };
}

export default async function ItemDetailPage({ params }: Props) {
  const { slug } = await params;
  const item = await getItemBySlug(db, slug);
  if (!item) notFound();

  const tier = cheapestTier(item.rentalPriceTiers);
  const defaultStart = addHours(new Date(), 24);
  const defaultEnd = tier ? addHours(defaultStart, Math.max(tier.minDurationHours, 1)) : addHours(defaultStart, 24);

  const availableQty = tier
    ? await getAvailableQty(db, { itemId: item.id, period: { start: defaultStart, end: defaultEnd } })
    : 0;

  // Audit U1.5 — `getStoreRating`/`listItemReviews` existed since Fase 10 with no page ever
  // reading them. Store-level average (this item's own toko), item-level review list.
  const [storeRating, itemReviews, storeTrustStats] = await Promise.all([
    getStoreRating(db, item.storeId),
    listItemReviews(db, item.id),
    getStoreTrustStats(db, item.storeId),
  ]);

  // Public page: a signed-out visitor still gets the full server-rendered listing, only the
  // add-to-cart affordance differs.
  const session = await getSession();
  const addresses = session ? await listUserAddresses(db, session.user.id) : [];
  // Analytics-only ("recent" filter, Fase 14) — awaited so it isn't dropped on serverless,
  // but a failure here must never break the page render.
  if (session) {
    try {
      await recordItemView(db, { itemId: item.id, userId: session.user.id });
    } catch {
      // best-effort
    }
  }

  const url = `${env.APP_URL}/items/${item.slug}`;

  return (
    // Extra bottom padding (mobile only) clears the STICKY_CTA_MOBILE bar this page renders
    // via `AddToCartPanel` — on top of the `(public)` layout's own tab-bar clearance, since the
    // CTA bar sits ABOVE the tab bar and is taller than the gap that clearance alone reserves.
    <div
      className={cn(
        "mx-auto flex w-full max-w-6xl flex-col gap-8 px-4 py-8 md:py-10 md:pb-10",
        STICKY_CTA_EXTRA_PB_MOBILE,
      )}
    >
      <script
        {...jsonLd(
          breadcrumbList([
            { name: "Beranda", url: env.APP_URL },
            { name: item.storeName, url: `${env.APP_URL}/stores/${item.storeSlug}` },
            { name: item.name, url },
          ]),
        )}
      />
      <script
        {...jsonLd(
          productWithOffer({
            name: item.name,
            description: item.description,
            url,
            images: item.images.map((image) => image.url),
            priceRupiah: tier?.pricePerUnit ?? 0n,
            availability: availableQty > 0 ? "InStock" : "OutOfStock",
            sellerName: item.storeName,
          }),
        )}
      />

      {/* Design audit (Phase 6.5 finding #12 / Phase 8 conformance sweep) — benchmark
          marketplaces use a back arrow on mobile product pages and reserve the full breadcrumb
          trail for desktop, where there's room for it. */}
      <Link
        href={`/stores/${item.storeSlug}`}
        aria-label="Kembali ke toko"
        className="flex w-fit items-center gap-1 text-sm text-muted-foreground md:hidden"
      >
        <span aria-hidden="true">←</span> {item.storeName}
      </Link>
      <nav aria-label="Breadcrumb" className="hidden text-sm text-muted-foreground md:block">
        <Link href="/">Beranda</Link> / <Link href={`/stores/${item.storeSlug}`}>{item.storeName}</Link> /{" "}
        <span>{item.name}</span>
      </nav>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
        <ImageGallery images={item.images} alt={item.name} />

        <div className="flex flex-col gap-4">
          <div>
            <h1 className="font-heading text-2xl font-semibold md:text-3xl">{item.name}</h1>
            <Link href={`/stores/${item.storeSlug}`} className="text-sm text-muted-foreground hover:underline">
              {item.storeName} · {item.storeCity}, {item.storeProvince}
            </Link>
            <div className="mt-1">
              <StoreRatingBadge rating={storeRating} />
            </div>
            <StoreTrustLine createdAt={item.storeCreatedAt} stats={storeTrustStats} compact />
          </div>

          {/* Design audit (Phase 6.5 finding #4) — price must outweigh the item name (h1
              above), not read as roughly equal to it. */}
          {tier && (
            <p className="text-3xl font-bold text-primary md:text-4xl">
              {formatRupiah(tier.pricePerUnit)}
              <span className="text-base font-normal text-muted-foreground">
                {" "}
                / {tier.billingUnitHours >= 24 ? "hari" : "jam"}
              </span>
            </p>
          )}

          {item.description && <p className="text-sm text-muted-foreground">{item.description}</p>}

          {item.cancellationPolicy && (
            <div className="rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
              <h2 className="font-semibold">Kebijakan pembatalan: {item.cancellationPolicy.name}</h2>
              <p className="mt-1 text-muted-foreground">
                Persentase refund sewa ditentukan oleh waktu pembatalan sebelum periode sewa dimulai.
              </p>
              <div className="mt-3 flex flex-col gap-1">
                {item.cancellationPolicy.tiers.map((policyTier) => (
                  <div key={policyTier.minHoursBeforeStart} className="flex justify-between gap-4">
                    <span>≥ {policyTier.minHoursBeforeStart} jam sebelum mulai</span>
                    <span className="font-medium">{policyTier.refundPercent}% refund sewa</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <h2 className="text-base font-semibold">Pilih periode sewa</h2>
          <AddToCartPanel
            itemId={item.id}
            defaultPeriodStart={defaultStart.toISOString()}
            defaultPeriodEnd={defaultEnd.toISOString()}
            isSignedIn={session !== null}
            addresses={addresses.map((address) => ({
              id: address.id,
              label: address.label,
              fullAddress: address.fullAddress,
            }))}
          />

          {item.rentalPriceTiers.length > 0 && (
            <div className="flex flex-col gap-2">
              <h2 className="text-base font-semibold">Tarif sewa</h2>
              <table className="w-full text-sm">
                <tbody>
                  {item.rentalPriceTiers.map((rentalTier, index) => (
                    <tr key={index} className="border-b border-border last:border-0">
                      <td className="py-2 text-muted-foreground">
                        {rentalTier.minDurationHours}
                        {rentalTier.maxDurationHours ? `–${rentalTier.maxDurationHours}` : "+"} jam
                      </td>
                      <td className="py-2 text-right font-medium">{formatRupiah(rentalTier.pricePerUnit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <h2 className="text-base font-semibold">Ulasan</h2>
            <ItemReviewList
              reviews={itemReviews.map((review) => ({
                id: review.id,
                accuracy: review.accuracy,
                function: review.function,
                communication: review.communication,
                comment: review.comment,
                createdAt: review.createdAt.toISOString(),
              }))}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
