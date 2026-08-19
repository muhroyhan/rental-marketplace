import { cartEntries } from "./cart";
import { availabilityEntries } from "./availability";
import { checkoutEntries } from "./checkout";
import { pricingEntries } from "./pricing";
import { orderFulfillmentEntries } from "./order-fulfillment";
import { disputeEntries } from "./dispute";
import { withdrawalEntries } from "./withdrawal";
import { identityEntries } from "./identity";
import type { GuideEntry, RouteGroup } from "../types";

/**
 * The same content files, grouped for the `/how-it-works` architecture page (G4) — one flow
 * from "can I even book this" through "what did I just pay for", then (G5) the vendor/admin
 * side of the same orders: fulfillment, disputes, withdrawals, and account moderation. Kept
 * here rather than as a `section` field on `GuideEntry` itself: nothing else needs an entry
 * to know its own section, and this array is the one place that ordering has to be decided
 * anyway.
 */
export const guideSections: { title: string; entries: GuideEntry[] }[] = [
  { title: "Ketersediaan & Booking", entries: availabilityEntries },
  { title: "Keranjang & Pengiriman", entries: cartEntries },
  { title: "Perhitungan Harga", entries: pricingEntries },
  { title: "Checkout & Pembayaran", entries: checkoutEntries },
  { title: "Fulfillment Vendor & Admin", entries: orderFulfillmentEntries },
  { title: "Resolusi Dispute", entries: disputeEntries },
  { title: "Pencairan Dana", entries: withdrawalEntries },
  { title: "Administrasi Pengguna", entries: identityEntries },
];

const allEntries: GuideEntry[] = guideSections.flatMap((section) => section.entries);

export const guideRegistry: Record<string, GuideEntry> = Object.fromEntries(
  allEntries.map((entry) => [entry.id, entry]),
);

export function getGuideEntry(id: string): GuideEntry | undefined {
  return guideRegistry[id];
}

export function listGuideEntriesForRouteGroup(group: RouteGroup): GuideEntry[] {
  return Object.values(guideRegistry).filter((entry) => entry.routeGroups.includes(group));
}

/**
 * Entries whose `pages` prefix matches `pathname`. Entries without `pages` are treated as
 * page-agnostic and always match — the "behind the scenes" panel (G3) is the main consumer.
 */
export function listGuideEntriesForPage(pathname: string): GuideEntry[] {
  return Object.values(guideRegistry).filter(
    (entry) => !entry.pages || entry.pages.some((prefix) => pathname.startsWith(prefix)),
  );
}
