"use client";

import { cn } from "@/lib/utils";
import { useGuideTourIsRunning } from "@/lib/guide/tour-store";
import { useGuide } from "./use-guide";
import { GuideTour } from "./guide-tour";
import { GuideBehindTheScenes } from "./guide-behind-the-scenes";

/**
 * Sits above BOTH the fixed `BottomTabBar` and a page's own `STICKY_CTA_MOBILE` bar, using the
 * same tokens those two are measured by (`page-shell.tsx` / `globals.css`) rather than a guessed
 * pixel value — the exact drift the design audit's finding #11 was about. Above `md` neither bar
 * exists and the dock just sits in the corner.
 */
const CLEARANCE =
  "bottom-[calc(var(--tab-bar-height)_+_var(--sticky-cta-height)_+_var(--safe-bottom)_+_0.5rem)] md:bottom-6";

/**
 * Docked bottom-LEFT above `md`, not bottom-right. Every page the guide reaches keeps its primary
 * action in the right-hand `aside` (cart's "Lanjut ke checkout", checkout's "Buat pesanan"), and
 * a bottom-right panel sat on top of it — covering the one control a visitor must never lose.
 *
 * Two longhands, never the `md:inset-x-auto` shorthand alongside them: `cn` runs tailwind-merge,
 * which treats `inset-x-*` as owning both `left` and `right`, so a later shorthand DELETES the
 * longhands from the class list entirely — `md:left-6` and `md:right-auto` silently vanished and
 * the dock collapsed onto the viewport's left edge, clipped. Same trap `dialog.tsx` documents.
 */
const SIDE = "md:left-6 md:right-auto";

/**
 * The guide's single floating surface. Both the tour and the "behind the scenes" panel want the
 * same corner, so one container owns the position and stacks them — two independently-`fixed`
 * widgets would have quietly overlapped at exactly the viewport widths nobody screenshots.
 *
 * While the tour is running its bar takes the dock alone: the panel's trigger would otherwise
 * offer a second way into content the tour is already showing, over the top of it.
 *
 * The outer wrapper is `pointer-events-none`, with `pointer-events-auto` put back on each
 * child individually — found by G4's phase-14 mobile capture: on `/cart`, this box's flex gap
 * happened to land exactly over `cart.promo-snapshot`'s own "Lihat detail teknis" trigger, and
 * a real tap there would have hit the dock's empty space instead of the callout underneath it,
 * with no scroll position that moves a `fixed` box out of the way. `pointer-events: none` isn't
 * inherited past an explicit `auto` on a descendant, so the pills stay clickable while the gaps
 * between and around them stop silently absorbing taps meant for whatever is under this corner.
 */
export function GuideDock() {
  const { enabled } = useGuide();
  const tourRunning = useGuideTourIsRunning();

  if (!enabled) return null;

  return (
    <div
      className={cn(
        "pointer-events-none fixed inset-x-4 z-50 flex flex-col items-end gap-2 md:w-auto md:items-start",
        SIDE,
        CLEARANCE,
      )}
    >
      {/* Each child renders nothing when it has nothing to say, so an empty dock is invisible. */}
      <div className="pointer-events-auto">
        <GuideTour />
      </div>
      {tourRunning ? null : (
        <div className="pointer-events-auto">
          <GuideBehindTheScenes />
        </div>
      )}
    </div>
  );
}
