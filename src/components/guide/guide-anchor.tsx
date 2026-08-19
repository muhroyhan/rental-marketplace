"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { getGuideEntry } from "@/lib/guide/content";
import { guideTourStore, useIsGuideStepActive } from "@/lib/guide/tour-store";
import { useGuide } from "./use-guide";
import { GuideCallout } from "./guide-callout";

/**
 * The only integration point pages need to opt into the guide. When the guide is off, or `id`
 * has no matching registry entry, `children` renders exactly as-is — no wrapper element, no
 * extra markup left in the DOM. Never reaches into `src/modules/*`; it only ever reads a
 * pre-written registry entry keyed by `id`.
 *
 * Mounting also registers the entry with the tour store, which is how `GuideTour` knows which
 * explanations exist on the current page and in what order.
 */
export function GuideAnchor({
  id,
  children,
  inline = false,
}: {
  id: string;
  children: ReactNode;
  /**
   * `true` sizes the callout to its content instead of stretching to fill its row — for
   * wrapping a single control that already sits at its own natural width (a lone button, a
   * badge), not a block-level section. Default `false` matches every G1-G4 anchor, all of
   * which wrap block content (cards, form sections) that DOES need to fill its column — see
   * `GuideCallout`'s own `w-full` comment for the collapsing-card bug that made `w-full` the
   * default in the first place. Found necessary in G5: without it, `order.vendor-confirmed
   * -forfeiture` stretched vendor orders' "Konfirmasi" button to the full row width, pushing
   * its sibling "Tolak" onto its own line — a lone button gaining a sibling changed the layout
   * a caller had no way to opt out of.
   */
  inline?: boolean;
}) {
  const { enabled } = useGuide();
  const entry = getGuideEntry(id);
  const ref = useRef<HTMLSpanElement | null>(null);
  const active = useIsGuideStepActive(id);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    return guideTourStore.register(id, element);
  }, [id, enabled, entry]);

  if (!enabled || !entry) {
    return <>{children}</>;
  }

  return (
    <GuideCallout entry={entry} ref={ref} active={active} inline={inline}>
      {children}
    </GuideCallout>
  );
}
