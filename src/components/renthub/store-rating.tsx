import type { StoreRatingSummary } from "@/modules/dispute/review";
import type { StoreTrustStats } from "@/modules/catalog/queries";

const JOIN_DATE_FORMAT = new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric" });

/**
 * Shared `getStoreRating` rendering — audit U1.5's "connect it to discovery/search" half.
 * `count === 0` renders NOTHING, mirroring `getStoreRating`'s own "never a fake 0" rule: a
 * store with zero reviews is unrated, not rated zero.
 */
export function StoreRatingBadge({ rating }: { rating: StoreRatingSummary }) {
  if (rating.count === 0 || rating.overall === null) return null;
  return (
    <span className="inline-flex items-center gap-1 text-sm">
      {/* `--warning` itself is a light/bright amber (background tint) — too low-contrast to
          read as text on its own; `-foreground` is the token's paired legible ink. */}
      <span aria-hidden className="text-warning-foreground">★</span>
      <span className="font-medium">{rating.overall.toFixed(1)}</span>
      <span className="text-muted-foreground">({rating.count} ulasan)</span>
    </span>
  );
}

/**
 * Design audit (Phase 6.5 finding #5) — the store trust layer, built ONLY from real,
 * verifiable data: join date (`store.createdAt`), published item count, and completed
 * rental count (`getStoreTrustStats`). Deliberately excludes a tier/badge ("Power
 * Merchant"), response rate, or follower count — none of those exist anywhere in the
 * schema, and this component is specifically about not fabricating trust signals.
 *
 * `compact` drops the join date for the item-detail surface, where the store header
 * already links out to the full store page — the full three-signal line is store page-only.
 */
export function StoreTrustLine({
  createdAt,
  stats,
  compact = false,
}: {
  createdAt: Date;
  stats: StoreTrustStats;
  compact?: boolean;
}) {
  const parts: string[] = [];
  if (!compact) parts.push(`Bergabung sejak ${JOIN_DATE_FORMAT.format(createdAt)}`);
  parts.push(`${stats.publishedItemCount} item`);
  if (stats.completedRentalCount > 0) parts.push(`${stats.completedRentalCount}x disewa`);

  return <p className="text-sm text-muted-foreground">{parts.join(" · ")}</p>;
}

export type SerializedItemReview = {
  id: string;
  accuracy: number;
  function: number;
  communication: number;
  comment: string | null;
  createdAt: string;
};

/** The review LIST — `listItemReviews`, rendered on the item detail page. */
export function ItemReviewList({ reviews }: { reviews: SerializedItemReview[] }) {
  if (reviews.length === 0) {
    return <p className="text-sm text-muted-foreground">Belum ada ulasan untuk item ini.</p>;
  }

  return (
    <ol className="flex flex-col gap-3">
      {reviews.map((review) => (
        <li key={review.id} className="rounded-lg bg-card p-3 text-sm ring-1 ring-foreground/10">
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span>Ketepatan {"★".repeat(review.accuracy)}</span>
            <span>Fungsi {"★".repeat(review.function)}</span>
            <span>Komunikasi {"★".repeat(review.communication)}</span>
          </div>
          {review.comment && <p className="mt-1">{review.comment}</p>}
        </li>
      ))}
    </ol>
  );
}
