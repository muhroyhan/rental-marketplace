import type { StoreRatingSummary } from "@/modules/dispute/review";

/**
 * Shared `getStoreRating` rendering — audit U1.5's "connect it to discovery/search" half.
 * `count === 0` renders NOTHING, mirroring `getStoreRating`'s own "never a fake 0" rule: a
 * store with zero reviews is unrated, not rated zero.
 */
export function StoreRatingBadge({ rating }: { rating: StoreRatingSummary }) {
  if (rating.count === 0 || rating.overall === null) return null;
  return (
    <span className="inline-flex items-center gap-1 text-sm">
      <span aria-hidden>★</span>
      <span className="font-medium">{rating.overall.toFixed(1)}</span>
      <span className="text-muted-foreground">({rating.count} ulasan)</span>
    </span>
  );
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
        <li key={review.id} className="rounded-lg border border-border p-3 text-sm">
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
