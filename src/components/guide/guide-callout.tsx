"use client";

import type { ReactNode, Ref } from "react";
import Link from "next/link";
import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { ArrowUpRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { GuideEntry } from "@/lib/guide/types";

function CitationList({ citations }: { citations: GuideEntry["citations"] }) {
  if (citations.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 border-t border-border/60 pt-2">
      {citations.map((citation) => (
        <li key={`${citation.path}:${citation.lines ?? ""}`} className="text-xs text-muted-foreground">
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
            {citation.path}
            {citation.lines ? `:${citation.lines}` : ""}
          </code>
          {citation.note ? ` — ${citation.note}` : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * Shared by the inline callout, the tour bar, the "behind the scenes" panel (G3), and the
 * `/how-it-works` architecture page itself (G4), so all four render an entry identically.
 *
 * `showTitle` exists because only the popover reaches this with no title already on screen. The
 * tour bar and the panel print `entry.title` themselves as the thing you clicked, and repeating
 * it inside the expanded detail read as a rendering bug rather than a heading.
 *
 * `showArchLink` exists for the reverse reason: the architecture page is `entry.relatedArchPage`
 * itself. Leaving the link on there would render a card linking to its own anchor.
 */
export function GuideEntryDetail({
  entry,
  className,
  showTitle = true,
  showArchLink = true,
}: {
  entry: GuideEntry;
  className?: string;
  showTitle?: boolean;
  showArchLink?: boolean;
}) {
  return (
    <div className={cn("flex flex-col gap-2 text-sm", className)}>
      {showTitle ? <p className="font-heading text-sm font-medium">{entry.title}</p> : null}
      <p className="text-muted-foreground">{entry.technicalDetail}</p>
      <CitationList citations={entry.citations} />
      {showArchLink && entry.relatedArchPage ? (
        <Link
          href={entry.relatedArchPage}
          target="_blank"
          rel="noopener noreferrer"
          className="flex w-fit items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"
        >
          Baca versi lengkap di halaman arsitektur
          <ArrowUpRightIcon className="size-3" aria-hidden />
        </Link>
      ) : null}
    </div>
  );
}

const TRIGGER_LABEL = "Lihat detail teknis";
const triggerClassName =
  "h-auto w-fit gap-1 px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground";

/**
 * Two-level guide callout: `entry.shortCaption` is always visible next to the wrapped
 * `children`; "Lihat detail teknis" reveals `entry.technicalDetail` + citations.
 *
 * Two separate expand primitives, not one: on mobile the detail expands inline (`Collapsible`)
 * because a floating popup is easy to trigger by accident on a small touch target and easy to
 * lose track of once it detaches from the flow; on desktop it floats next to the trigger
 * (`Popover`), matching `dialog.tsx`'s bottom-sheet-mobile / floating-desktop split in spirit.
 * Each breakpoint's trigger is hidden via CSS on the other, and manages its own open state
 * independently — only one is ever interactive at a time.
 */
export function GuideCallout({
  entry,
  children,
  active = false,
  inline = false,
  ref,
}: {
  entry: GuideEntry;
  children?: ReactNode;
  /** Highlighted because the guided tour is currently standing on this entry. */
  active?: boolean;
  /** See `GuideAnchor`'s own doc comment — sizes to content instead of stretching to fill. */
  inline?: boolean;
  ref?: Ref<HTMLSpanElement>;
}) {
  return (
    <span
      ref={ref}
      data-guide-entry={entry.id}
      data-guide-active={active || undefined}
      className={cn(
        // `flex w-full`, NOT `inline-flex`: an inline-flex wrapper sizes to its content, which
        // silently shrank every block-level element wrapped here (the checkout page's section
        // cards rendered at content width instead of filling their column). `min-w-0` keeps a
        // long unbroken caption from pushing the whole column wider than its grid track.
        //
        // `inline` flips both: `w-fit` so the wrapper stops claiming its row's full width (G5 —
        // it was stretching a lone "Konfirmasi" button across the row and shoving its sibling
        // "Tolak" onto its own line), and `items-start` overrides flexbox's default cross-axis
        // `stretch`, which was ALSO what stretched the button itself to that same full width —
        // `w-fit` on the wrapper alone would not have fixed that part.
        "flex scroll-mt-24 flex-col gap-1.5 rounded-xl transition-shadow",
        inline ? "w-fit items-start" : "w-full min-w-0",
        active && "p-2 ring-2 ring-primary ring-offset-2 ring-offset-background",
      )}
    >
      {children}
      <span className="text-xs text-muted-foreground">{entry.shortCaption}</span>
      <Popover>
        {/*
         * `onClick` here, not on the whole callout: found via G5 — `/admin/orders` wraps each
         * row in a `<Link>` for a big click target, and this trigger sat inside it undetected,
         * so clicking "Lihat detail teknis" to read a citation silently navigated away instead.
         * `stopPropagation()` alone was not enough: the click's TARGET is still a link
         * descendant, so the browser's native default action (navigate to `href`) still fires
         * unless `preventDefault()` is also called. Scoped to just the trigger — putting this
         * on the callout's root span instead also caught clicks on the "Baca versi lengkap"
         * link a few lines below, silently killing ITS navigation too.
         */}
        <PopoverTrigger
          render={<Button variant="ghost" size="xs" className={cn("hidden md:inline-flex", triggerClassName)} />}
          onClick={(event: React.MouseEvent) => {
            event.stopPropagation();
            event.preventDefault();
          }}
        >
          {TRIGGER_LABEL}
        </PopoverTrigger>
        <PopoverContent>
          <GuideEntryDetail entry={entry} />
        </PopoverContent>
      </Popover>
      <CollapsiblePrimitive.Root className="md:hidden">
        <CollapsiblePrimitive.Trigger
          render={<Button variant="ghost" size="xs" className={triggerClassName} />}
          onClick={(event: React.MouseEvent) => {
            event.stopPropagation();
            event.preventDefault();
          }}
        >
          {TRIGGER_LABEL}
        </CollapsiblePrimitive.Trigger>
        {/*
         * `relative z-[60]`, above `GuideDock`'s `z-50`: unlike the tour bar and the "behind the
         * scenes" panel (a portalled Dialog, which already stacks above everything by default),
         * this panel expands INLINE in normal page flow. Found via G4's phase-14 mobile capture —
         * a callout near the bottom of a short page expands right where the dock floats, and
         * without an explicit z-index the dock's later paint order buried content the visitor
         * had just asked to see under it.
         */}
        <CollapsiblePrimitive.Panel className="relative z-60 overflow-hidden data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0">
          <GuideEntryDetail entry={entry} className="mt-2 rounded-lg border border-border bg-muted/40 p-3" />
        </CollapsiblePrimitive.Panel>
      </CollapsiblePrimitive.Root>
    </span>
  );
}
