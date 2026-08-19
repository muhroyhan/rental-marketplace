"use client";

import { useSyncExternalStore } from "react";

type Listener = () => void;

const EMPTY_STEPS: readonly string[] = Object.freeze([]);

/**
 * Which guide entries are actually mounted on the page right now, in DOM order.
 *
 * An external store rather than React state for the same reason `use-guide-storage.ts` is one:
 * anchors register from an effect, and pushing that through `setState` would be the cascading
 * "setState in an effect" pattern the repo's React Compiler lint rejects. `useSyncExternalStore`
 * is the sanctioned way to read it back.
 *
 * Registration is keyed by entry id, so an entry rendered twice on one page collapses to the
 * last anchor that mounted — the tour visits each explanation once, not once per placement.
 */
class GuideTourStore {
  private elements = new Map<string, HTMLElement>();
  private listeners = new Set<Listener>();
  private orderedIds: readonly string[] = EMPTY_STEPS;
  private activeId: string | null = null;

  register = (id: string, element: HTMLElement): (() => void) => {
    this.elements.set(id, element);
    this.recomputeOrder();
    return () => {
      this.elements.delete(id);
      if (this.activeId === id) this.activeId = null;
      this.recomputeOrder();
    };
  };

  elementFor = (id: string): HTMLElement | undefined => this.elements.get(id);

  setActive = (id: string | null): void => {
    if (this.activeId === id) return;
    this.activeId = id;
    this.emit();
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSteps = (): readonly string[] => this.orderedIds;
  getServerSteps = (): readonly string[] => EMPTY_STEPS;
  getActiveId = (): string | null => this.activeId;
  getServerActiveId = (): string | null => null;

  private recomputeOrder(): void {
    const ids = [...this.elements.entries()]
      .sort(([, a], [, b]) => {
        const position = a.compareDocumentPosition(b);
        if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return 0;
      })
      .map(([id]) => id);

    // Replace the snapshot only when it genuinely changed: `useSyncExternalStore` re-renders
    // whenever `getSnapshot()` returns a new reference, so handing back a fresh array on every
    // notification would loop forever.
    const unchanged =
      ids.length === this.orderedIds.length && ids.every((id, index) => id === this.orderedIds[index]);
    if (unchanged) {
      this.emit();
      return;
    }
    this.orderedIds = Object.freeze(ids);
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const guideTourStore = new GuideTourStore();

export function useGuideTourSteps(): readonly string[] {
  return useSyncExternalStore(
    guideTourStore.subscribe,
    guideTourStore.getSteps,
    guideTourStore.getServerSteps,
  );
}

export function useGuideTourActiveId(): string | null {
  return useSyncExternalStore(
    guideTourStore.subscribe,
    guideTourStore.getActiveId,
    guideTourStore.getServerActiveId,
  );
}

/** Boolean snapshot on purpose — a primitive is always referentially stable. */
export function useIsGuideStepActive(id: string): boolean {
  return useSyncExternalStore(
    guideTourStore.subscribe,
    () => guideTourStore.getActiveId() === id,
    () => false,
  );
}

/**
 * Whether the tour is actually standing on a step. Not simply `activeId !== null`: an entry can
 * be made active and then unmount (navigation, a collapsed section), which would otherwise read
 * as "running" to everything except the tour bar itself. The dock and the tour must agree.
 */
export function useGuideTourIsRunning(): boolean {
  const steps = useGuideTourSteps();
  const activeId = useGuideTourActiveId();
  return activeId !== null && steps.includes(activeId);
}
