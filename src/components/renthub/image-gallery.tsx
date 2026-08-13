import Image from "next/image";

/**
 * Statically rendered (no click-to-swap state) so the hero image ships in the initial
 * HTML rather than behind a client interaction — plan §7's AEO/GEO requirement that page
 * content not hide behind JS-only affordances.
 */
export function ImageGallery({ images, alt }: { images: { url: string }[]; alt: string }) {
  if (images.length === 0) {
    return <div className="aspect-square w-full rounded-xl bg-muted" aria-hidden />;
  }

  const [hero, ...rest] = images;

  return (
    <div className="flex flex-col gap-2">
      <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-muted">
        <Image
          src={hero.url}
          alt={alt}
          fill
          sizes="(min-width: 768px) 50vw, 100vw"
          className="object-cover"
          priority
        />
      </div>
      {rest.length > 0 && (
        <div className="grid grid-cols-4 gap-2">
          {rest.slice(0, 4).map((image, index) => (
            <div key={image.url} className="relative aspect-square overflow-hidden rounded-lg bg-muted">
              <Image src={image.url} alt={`${alt} ${index + 2}`} fill sizes="25vw" className="object-cover" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
