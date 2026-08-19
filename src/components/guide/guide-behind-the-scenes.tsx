"use client";

import { useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { CrosshairIcon, LayersIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { listGuideEntriesForPage } from "@/lib/guide/content";
import { guideTourStore, useGuideTourSteps } from "@/lib/guide/tour-store";
import type { GuideEntry } from "@/lib/guide/types";
import { GuideEntryDetail } from "./guide-callout";

/**
 * Entries relevant to `pathname`, ordered so the ones a visitor can actually point at come
 * first, in the order they appear on screen; everything else keeps registry order behind them.
 */
function useEntriesForPage(pathname: string, mountedIds: readonly string[]): GuideEntry[] {
  return useMemo(() => {
    const rank = (id: string) => {
      const index = mountedIds.indexOf(id);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    return [...listGuideEntriesForPage(pathname)].sort((a, b) => rank(a.id) - rank(b.id));
  }, [pathname, mountedIds]);
}

function EntryRow({
  entry,
  mounted,
  onJump,
}: {
  entry: GuideEntry;
  mounted: boolean;
  onJump: (id: string) => void;
}) {
  return (
    <li className="flex flex-col gap-1.5 border-b border-border/60 pb-3 last:border-b-0 last:pb-0">
      <p className="font-heading text-sm font-medium">{entry.title}</p>
      <p className="text-xs text-muted-foreground">{entry.shortCaption}</p>

      <div className="flex flex-wrap items-center gap-1">
        <CollapsiblePrimitive.Root>
          <CollapsiblePrimitive.Trigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className="h-auto w-fit px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
              />
            }
          >
            Lihat detail teknis
          </CollapsiblePrimitive.Trigger>
          <CollapsiblePrimitive.Panel className="overflow-hidden data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0">
            <GuideEntryDetail
              entry={entry}
              showTitle={false}
              className="mt-2 rounded-lg border border-border bg-muted/40 p-3"
            />
          </CollapsiblePrimitive.Panel>
        </CollapsiblePrimitive.Root>

        {mounted ? (
          <Button
            variant="ghost"
            size="xs"
            className="h-auto w-fit px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => onJump(entry.id)}
          >
            <CrosshairIcon aria-hidden />
            Tunjukkan di halaman
          </Button>
        ) : (
          // No jump target on purpose: this entry explains work this page triggers but never
          // draws — the whole reason the panel lists more than the tour walks.
          <span className="px-1.5 py-0.5 text-xs text-muted-foreground/80">
            Tanpa penanda di halaman ini
          </span>
        )}
      </div>
    </li>
  );
}

/**
 * "Di balik layar" — every guide entry that applies to the current route, not only the ones a
 * page happened to hang a `GuideAnchor` on.
 *
 * That gap is the point. The tour (G2) can only walk anchors that are mounted, so logic with no
 * natural spot in the UI — the advisory lock a quantity change takes, the delivery-combining
 * decision already made back on the item page — would otherwise never be explained anywhere.
 * Selection is by `entry.pages` prefix (see `listGuideEntriesForPage`), so a page opts in by
 * existing at that path; it needs no code of its own.
 *
 * `usePathname` is safe to call unguarded here today because `cacheComponents` is off in
 * `next.config.ts`; were it ever enabled, this component would suspend on routes with dynamic
 * params (`/items/[id]`) and would need a `Suspense` boundary around the dock.
 */
export function GuideBehindTheScenes() {
  const pathname = usePathname();
  const mountedIds = useGuideTourSteps();
  const entries = useEntriesForPage(pathname, mountedIds);
  const [open, setOpen] = useState(false);

  if (entries.length === 0) return null;

  /**
   * Reuses the tour's own active-step state rather than inventing a second highlight: the ring
   * a visitor sees after jumping is `GuideCallout`'s `active` ring, and the tour bar takes over
   * from there, so "show me" and "walk me through it" cannot drift apart visually.
   */
  function jumpTo(id: string) {
    setOpen(false);
    guideTourStore.setActive(id);
    guideTourStore.elementFor(id)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" className="shadow-md" />}>
        <LayersIcon aria-hidden />
        Di balik layar ({entries.length})
      </DialogTrigger>
      <DialogContent className="md:sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Di balik layar halaman ini</DialogTitle>
          <DialogDescription>
            {/* Counted, because the list scrolls: without a total, a reader has no way to tell
                that the rows below the fold exist at all. */}
            {entries.length} aturan bisnis ikut berjalan di halaman ini — termasuk yang tidak punya
            tampilan sendiri di layar.
          </DialogDescription>
        </DialogHeader>
        <ul className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto md:max-h-[65vh]">
          {entries.map((entry) => (
            <EntryRow
              key={entry.id}
              entry={entry}
              mounted={mountedIds.includes(entry.id)}
              onJump={jumpTo}
            />
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
