"use client";

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { ChevronLeftIcon, ChevronRightIcon, RouteIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getGuideEntry } from "@/lib/guide/content";
import { guideTourStore, useGuideTourActiveId, useGuideTourSteps } from "@/lib/guide/tour-store";
import { useGuide } from "./use-guide";
import { GuideEntryDetail } from "./guide-callout";

function useTourNavigation(steps: readonly string[], activeId: string | null) {
  const index = activeId ? steps.indexOf(activeId) : -1;

  function goTo(nextIndex: number) {
    const id = steps[nextIndex];
    if (!id) return;
    guideTourStore.setActive(id);
    guideTourStore.elementFor(id)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  return {
    index,
    isRunning: index >= 0,
    start: () => goTo(0),
    stop: () => guideTourStore.setActive(null),
    next: () => goTo(index + 1),
    prev: () => goTo(index - 1),
  };
}

/**
 * Sequential walkthrough of whatever guide entries the current page actually mounted. It adds no
 * overlay system of its own: the highlight is `GuideCallout`'s own `active` ring, and the panel
 * reuses `GuideEntryDetail`, so a step reads exactly like the inline callout it points at.
 *
 * Renders in normal flow: `GuideDock` owns where the guide's floating surfaces sit and the
 * clearance math that keeps them off the mobile bars, so the tour and the "behind the scenes"
 * panel cannot drift apart or overlap.
 */
export function GuideTour() {
  const { enabled } = useGuide();
  const steps = useGuideTourSteps();
  const activeId = useGuideTourActiveId();
  const { index, isRunning, start, stop, next, prev } = useTourNavigation(steps, activeId);

  if (!enabled || steps.length === 0) return null;

  if (!isRunning) {
    return (
      <Button size="sm" variant="outline" className="shadow-md" onClick={start}>
        <RouteIcon aria-hidden />
        Mulai tur ({steps.length} langkah)
      </Button>
    );
  }

  const entry = activeId ? getGuideEntry(activeId) : undefined;
  if (!entry) return null;

  return (
    <div
      role="region"
      aria-label="Tur panduan portofolio"
      className="w-full max-w-xl rounded-2xl bg-popover p-3 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/10 md:w-96"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium text-muted-foreground">
          Langkah {index + 1} dari {steps.length}
        </p>
        <Button variant="ghost" size="icon-xs" aria-label="Tutup tur" onClick={stop}>
          <XIcon aria-hidden />
        </Button>
      </div>

      <p className="mt-1 font-heading text-sm font-medium">{entry.title}</p>
      <p className="mt-1 text-xs text-muted-foreground">{entry.shortCaption}</p>

      <CollapsiblePrimitive.Root>
        <CollapsiblePrimitive.Trigger
          render={
            <Button
              variant="ghost"
              size="xs"
              className="mt-1 h-auto w-fit px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
            />
          }
        >
          Lihat detail teknis
        </CollapsiblePrimitive.Trigger>
        <CollapsiblePrimitive.Panel className="overflow-hidden data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0">
          <GuideEntryDetail
            entry={entry}
            showTitle={false}
            className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-border bg-muted/40 p-3"
          />
        </CollapsiblePrimitive.Panel>
      </CollapsiblePrimitive.Root>

      <div className="mt-3 flex items-center justify-between gap-2">
        <Button variant="outline" size="sm" disabled={index === 0} onClick={prev}>
          <ChevronLeftIcon aria-hidden />
          Sebelumnya
        </Button>
        {index === steps.length - 1 ? (
          <Button size="sm" onClick={stop}>
            Selesai
          </Button>
        ) : (
          <Button size="sm" onClick={next}>
            Berikutnya
            <ChevronRightIcon aria-hidden />
          </Button>
        )}
      </div>
    </div>
  );
}
