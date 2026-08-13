import type { Rupiah } from "./money";

/** JSON-LD builders for the public route group (UI plan §14 — Fase 6). */

export type BreadcrumbItem = { name: string; url: string };

export function breadcrumbList(items: BreadcrumbItem[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

export function productWithOffer(input: {
  name: string;
  description?: string | null;
  url: string;
  images?: string[];
  priceRupiah: Rupiah;
  availability: "InStock" | "OutOfStock";
  sellerName: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: input.name,
    description: input.description ?? undefined,
    image: input.images,
    offers: {
      "@type": "Offer",
      url: input.url,
      priceCurrency: "IDR",
      price: input.priceRupiah.toString(),
      availability: `https://schema.org/${input.availability}`,
      seller: { "@type": "Organization", name: input.sellerName },
    },
  };
}

/**
 * `store` has no street-address column (UI plan §10's flagged schema gap) — `streetAddress`
 * is omitted entirely rather than fabricated.
 */
export function localBusiness(input: {
  name: string;
  description?: string | null;
  url: string;
  city: string;
  province: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "LocalBusiness",
    name: input.name,
    description: input.description ?? undefined,
    url: input.url,
    address: {
      "@type": "PostalAddress",
      addressLocality: input.city,
      addressRegion: input.province,
      addressCountry: "ID",
    },
  };
}

export function itemList(input: { name: string; items: { url: string; name: string }[] }) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: input.name,
    itemListElement: input.items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      url: item.url,
      name: item.name,
    })),
  };
}

/** Spread onto a `<script>` tag: `<script {...jsonLd(breadcrumbList([...]))} />`. */
export function jsonLd(data: object) {
  return {
    type: "application/ld+json" as const,
    dangerouslySetInnerHTML: { __html: JSON.stringify(data) },
  };
}
