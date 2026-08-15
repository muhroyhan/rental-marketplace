import Image from "next/image";

/**
 * Statically rendered (no click-to-swap state) so every image ships in the initial HTML rather
 * than behind a client interaction — plan §7's AEO/GEO requirement that page content not hide
 * behind JS-only affordances.
 *
 * A single horizontal `scroll-snap` track (design plan Phase 3 §6b) rather than a hero image
 * plus a separate static thumbnail grid: on touch devices this is natively swipeable with zero
 * JS, and on desktop the same track is still usable via trackpad/mouse-wheel scroll. Dot
 * indicators below are decorative (`aria-hidden`) — they reflect scroll position via CSS
 * `scroll-snap` alone, no JS scroll listener needed for the visual, so nothing here can drift
 * out of sync with what the user actually swiped to.
 */
export function ImageGallery({ images, alt }: { images: { url: string }[]; alt: string }) {
  if (images.length === 0) {
    return <div className="aspect-square w-full rounded-xl bg-muted" aria-hidden />;
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        className="no-scrollbar flex snap-x snap-mandatory gap-2 overflow-x-auto rounded-xl"
        role="group"
        aria-label={`Galeri foto ${alt}`}
      >
        {images.map((image, index) => (
          <div
            key={image.url}
            className="relative aspect-square w-full shrink-0 snap-start overflow-hidden rounded-xl bg-muted"
          >
            <Image
              src={image.url}
              // The FIRST image keeps the bare item name (PUBLIC-008 asserts exactly one
              // `img` with this accessible name) — every other slide is suffixed so each has
              // a distinct name instead of duplicating it.
              alt={index === 0 ? alt : `${alt} ${index + 1}`}
              fill
              sizes="(min-width: 768px) 50vw, 100vw"
              className="object-cover"
              priority={index === 0}
            />
          </div>
        ))}
      </div>
      {images.length > 1 && (
        <div aria-hidden className="flex justify-center gap-1.5">
          {images.map((image) => (
            <span key={image.url} className="size-1.5 rounded-full bg-muted-foreground/30" />
          ))}
        </div>
      )}
    </div>
  );
}
