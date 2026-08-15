import { cn } from "@/lib/utils";

/**
 * Bottom padding that keeps the last few pixels of a page clear of the fixed
 * `BottomTabBar` (mobile only — the bar is `md:hidden`, so the reservation is too).
 * `--safe-bottom` (globals.css) covers the iPhone home-indicator / Android gesture bar.
 *
 * Exported separately from `PageShell` because `(public)`'s pages own their own width
 * containers; that layout applies this to `<main>` without also re-constraining width.
 */
// The underscores matter: Tailwind turns them into spaces, and `calc()` REQUIRES whitespace
// around `+`. Written as `calc(4rem+...)` the browser rejects the whole declaration silently —
// measured, not assumed: without them `padding-bottom` computed to the base `py-8`, and the
// cart's "Lanjut ke checkout" button ended up underneath the bar.
// `--tab-bar-height` + `--safe-bottom` clears the bar exactly; +1.5rem so the last control
// doesn't rest flush against its edge (reads as an overlap even when it technically is not).
export const TAB_BAR_CLEARANCE =
  "pb-[calc(var(--tab-bar-height)_+_var(--safe-bottom)_+_1.5rem)] md:pb-0";

/**
 * Fixed-bottom CTA bar for mobile transactional pages (item detail, cart, checkout — design
 * plan Phase 3/5), sitting directly above `BottomTabBar`. Reuses `--tab-bar-height` so it can
 * never drift from the bar's real height the way `TAB_BAR_CLEARANCE` briefly did.
 *
 * `md:static` etc. restores normal in-flow layout at desktop widths — apply this to the ONE
 * button/link element that already exists in the tree rather than rendering a second copy, or
 * an accessible-name query (`getByRole("button", { name: ... })`) will match twice.
 */
export const STICKY_CTA_MOBILE =
  "fixed inset-x-0 bottom-[var(--tab-bar-height)] z-30 border-t border-border bg-background p-3 pb-[calc(0.75rem_+_var(--safe-bottom))] md:static md:inset-auto md:z-auto md:border-0 md:bg-transparent md:p-0";

/**
 * Extra bottom clearance a page needs ON TOP of `TAB_BAR_CLEARANCE` when it ALSO renders its
 * own `STICKY_CTA_MOBILE` bar (item detail, cart, checkout) — that bar stacks above the tab
 * bar, so its height has to be reserved too or trailing content renders underneath it (design
 * audit Phase 6.5 finding #11: cart's "Kode promo" box was getting covered). `+1rem` breathing
 * room, smaller than `TAB_BAR_CLEARANCE`'s `+1.5rem` since this stacks on top of that reserve,
 * not in place of it.
 *
 * Mobile-only, no `md:` variant included by design: pairing this with a page's own `md:pb-*`
 * on the same element would leave two rules fighting over `padding-bottom` at the same
 * breakpoint, whose winner depends on Tailwind's utility generation order — not something to
 * gamble on. A base (no-breakpoint) rule is always safely overridden by ANY `md:` rule that
 * applies at that width, so a page that already sets its own desktop bottom padding (e.g.
 * item detail's `md:pb-10`) can use this directly. A page with no desktop padding-bottom of
 * its own (cart, checkout — bare `flex flex-col gap-6`) should use `STICKY_CTA_CLEARANCE_MOBILE`
 * instead, which adds the explicit `md:pb-0` reset since nothing else provides one.
 */
export const STICKY_CTA_EXTRA_PB_MOBILE = "pb-[calc(var(--sticky-cta-height)_+_1rem)]";

/** See `STICKY_CTA_EXTRA_PB_MOBILE` — same value, plus `md:pb-0` for pages with no desktop `pb` of their own. */
export const STICKY_CTA_CLEARANCE_MOBILE = `${STICKY_CTA_EXTRA_PB_MOBILE} md:pb-0`;

const WIDTH = {
  /** Public + renter surfaces. Was `max-w-6xl` in `(public)` and `max-w-2xl` in `(renter)`. */
  consumer: "max-w-6xl",
  /** Vendor + admin: table-and-form operator tooling wants the extra columns. */
  operator: "max-w-7xl",
} as const;

/**
 * The one place page width and horizontal rhythm are decided, replacing the four different
 * `max-w-*` values the five layout files each picked independently.
 */
export function PageShell({
  variant = "consumer",
  className,
  children,
}: {
  variant?: keyof typeof WIDTH;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-slot="page-shell"
      className={cn(
        "mx-auto flex w-full flex-col gap-6 px-4 py-8",
        WIDTH[variant],
        variant === "consumer" && TAB_BAR_CLEARANCE,
        className,
      )}
    >
      {children}
    </div>
  );
}
